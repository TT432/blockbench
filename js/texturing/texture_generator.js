export const TextureGenerator = {
	background_color: new ColorPicker({
		id: 'background_color',
		name: 'data.color',
		private: true,
	}),
	face_data: {
		up:		{c1: '#b4d4e1', c2: '#ecf8fd', place: t => {return {x: t.posx+t.z, 		y: t.posy, 		w: t.x, 	h: t.z}}},
		down:	{c1: '#536174', c2: '#6e788c', place: t => {return {x: t.posx+t.z+t.x, 	y: t.posy, 		w: t.x, 	h: t.z}}},
		east:	{c1: '#43e88d', c2: '#7BFFA3', place: t => {return {x: t.posx, 			y: t.posy+t.z, 	w: t.z, 	h: t.y}}},
		north:	{c1: '#5bbcf4', c2: '#7BD4FF', place: t => {return {x: t.posx+t.z, 		y: t.posy+t.z, 	w: t.x, 	h: t.y}}},
		west:	{c1: '#f48686', c2: '#FFA7A4', place: t => {return {x: t.posx+t.z+t.x, 	y: t.posy+t.z, 	w: t.z, 	h: t.y}}},
		south:	{c1: '#f8dd72', c2: '#FFF899', place: t => {return {x: t.posx+t.z+t.x+t.z,y: t.posy+t.z, 	w: t.x, 	h: t.y}}},
	},
	/**
	 * 反馈#404：默认「像素密度」（对话框中 16/32/64… 各档预设的键，res_multiple = 键/16 = 每 UV 单位的像素数）。
	 * 优先按可用贴图反推（贴图像素宽 / 它的 UV 宽度 × 16），与「向模板追加」同一口径；
	 * 没有可用贴图时按工程纹理规格推：一个方块（Format.block_size 个 UV 单位）占 Project.texture_width 像素，
	 * 即密度 = 工程纹理宽 / block_size × 16。原先这里直接落硬编码 16，工程纹理尺寸不是 16 时
	 * 首次生成出的贴图单方块像素数就不对，只能再生成一次（此时已有贴图可反推）才对。
	 * 贴图还在解码时 width / UV 宽度为 0，同样不能作为依据，走下一条回退。
	 */
	getDefaultPixelDensity(prefer_texture) {
		let candidates = [];
		if (prefer_texture instanceof Texture) candidates.push(prefer_texture);
		let default_texture = Texture.getDefault();
		if (default_texture instanceof Texture && !candidates.includes(default_texture)) candidates.push(default_texture);
		for (let texture of candidates) {
			let uv_width = texture.getUVWidth();
			let density = (texture.width / uv_width) * 16;
			if (texture.width > 0 && uv_width > 0 && isFinite(density) && density > 0) return density;
		}
		let block_size = Format.block_size || 16;
		let texture_width = (Project && (Project.texture_width || Project.texture_height)) || block_size;
		let density = texture_width / block_size * 16;
		return (isFinite(density) && density > 0) ? density : 16;
	},
	addBitmapDialog(callback) {
		let type_options = {};
		if (Format.edit_mode) {
			type_options.template = 'dialog.create_texture.type.template'
			if (!Project.box_uv) {
				type_options.color_map = 'dialog.create_texture.type.color_map';
			}
		}
		type_options.blank = 'dialog.create_texture.type.blank';
		let resolution_presets = {
			16: null,
			32: null,
			64: null,
			128: null,
			256: null,
			512: null,
		};
		for (let key in resolution_presets) {
			resolution_presets[key] = (Format.block_size * (key / 16)) + 'x';
		}
		// 反馈#404：默认密度按可用贴图反推、没有可用贴图时按工程纹理规格推（见 getDefaultPixelDensity），
		// 不再落硬编码 16。预设只有 16/32/…/512 这几档，推出的值向上取最近的一档，
		// 保证下拉框取值与 StateMemory 记忆值都落在合法档位上。
		let resolution = TextureGenerator.getDefaultPixelDensity();
		if (!Object.prototype.hasOwnProperty.call(resolution_presets, resolution)) {
			let preset_keys = Object.keys(resolution_presets).map(key => parseInt(key));
			resolution = preset_keys.find(key => key >= resolution) ?? preset_keys[preset_keys.length - 1];
		}
		// 反馈#373：这张对话框记住上一次确认的设定（跨对话框、跨工程、跨启动继承），
		// 与「向模板追加元素」(#185) 同一套 StateMemory 记忆。名称不记——带出上一次的贴图名
		// 只会撞名；类型/像素密度受当前格式与模型条件限制，记忆值不合法时回退默认。
		const memory_defaults = {
			type: Object.keys(type_options)[0],
			resolution: resolution,
			resolution_vec: [Project.texture_width, Project.texture_height],
			color: undefined,
			color_enabled: false,
			adjust_uv: false,
			rearrange_uv: true,
			keep_uv_size: false,
			box_uv: false,
			power: true,
			double_use: true,
			combine_polys: true,
			max_edge_angle: 36,
			max_island_angle: 45,
			padding: Mesh.selected.length > 0,
			disable_mirror_uv: true,
		};
		StateMemory.init('texture_create_options', 'object', {});
		let remembered = Object.assign({}, memory_defaults, StateMemory.texture_create_options || {});
		if (type_options[remembered.type] === undefined) remembered.type = memory_defaults.type;
		if (!Object.prototype.hasOwnProperty.call(resolution_presets, remembered.resolution)) {
			remembered.resolution = memory_defaults.resolution;
		}
		if (!Array.isArray(remembered.resolution_vec)
			|| remembered.resolution_vec.length != 2
			|| remembered.resolution_vec.some(value => typeof value != 'number' || !isFinite(value))) {
			remembered.resolution_vec = memory_defaults.resolution_vec;
		}
		var dialog = new Dialog({
			id: 'add_bitmap',
			title: tl('action.create_texture'),
			width: 610,
			onBuild() {
				// 颜色走的是全局共享的 ColorPicker（构造后无法再用 form 的 value 改），
				// 记忆值在这里写回去；勾选态由 color 字段的 toggle_default 负责。
				if (remembered.color) TextureGenerator.background_color.set(remembered.color);
			},
			form: {
				name: {
					label: 'generic.name',
					value: 'texture'
				},
				folder: {
					label: 'dialog.create_texture.folder',
					condition: {features: ['texture_folder']}
				},
				type: {
					label: 'dialog.create_texture.type',
					type: 'inline_select',
					options: type_options,
					value: remembered.type,
					condition: Object.keys(type_options).length > 1
				},
				section2: "_",

				resolution: {
					label: 'dialog.create_texture.pixel_density',
					description: 'dialog.create_texture.pixel_density.desc',
					type: 'select',
					value: remembered.resolution,
					condition: (form) => (form.type == 'template'),
					options: resolution_presets
				},
				resolution_vec: {
					label: 'dialog.create_texture.resolution',
					type: 'vector',
					condition: (form) => (form.type == 'blank'),
					dimensions: 2,
					value: remembered.resolution_vec.slice(),
					min: 1,
					max: 2048
				},
				color: {
					label: 'data.color',
					type: 'color',
					colorpicker: TextureGenerator.background_color,
					value: remembered.color,
					toggle_enabled: true,
					toggle_default: remembered.color_enabled
				},

				adjust_uv: {
					label: 'dialog.create_texture.adjust_uv',
					description: 'dialog.create_texture.adjust_uv.desc',
					type: 'checkbox',
					value: remembered.adjust_uv,
					condition: (form) => (form.type == 'blank' && Outliner.elements.some(el => el.faces))
				},
				rearrange_uv: {
					label: 'dialog.create_texture.rearrange_uv',
					description: 'dialog.create_texture.rearrange_uv.desc',
					type: 'checkbox',
					value: remembered.rearrange_uv,
					condition: (form) => (form.type == 'template')
				},
				keep_uv_size: {
					label: 'dialog.create_texture.keep_uv_size',
					description: 'dialog.create_texture.keep_uv_size.desc',
					type: 'checkbox',
					value: remembered.keep_uv_size,
					// 社区版开关 community_texture_generator_keep_uv（默认关闭）：关闭时该选项不出现，
					// 行为点另有守卫（见 generateTemplate 的 uv_lock 分支）。
					condition: (form) => (form.type == 'template' && form.rearrange_uv && Settings.get('community_texture_generator_keep_uv'))
				},
				box_uv: {
					label: 'dialog.project.uv_mode.box_uv',
					type: 'checkbox',
					value: remembered.box_uv,
					condition: (form) => (form.type == 'template' && !Project.box_uv && Outliner.elements.some(el => el.getTypeBehavior('support_box_uv')))
				},
				power: {
					label: 'dialog.create_texture.power',
					description: 'dialog.create_texture.power.desc',
					type: 'checkbox',
					value: remembered.power,
					condition: (form) => (form.type !== 'blank' && (form.rearrange_uv || form.type == 'color_map'))
				},
				double_use: {
					label: 'dialog.create_texture.double_use',
					description: 'dialog.create_texture.double_use.desc',
					type: 'checkbox',
					value: remembered.double_use,
					condition: ((form) => (form.type == 'template' && form.rearrange_uv))
				},
				combine_polys: {
					label: 'dialog.create_texture.combine_polys',
					description: 'dialog.create_texture.combine_polys.desc',
					type: 'checkbox',
					value: remembered.combine_polys,
					condition: (form) => (form.type == 'template' && form.rearrange_uv && Mesh.selected.length)
				},
				max_edge_angle: {
					label: 'dialog.create_texture.max_edge_angle',
					description: 'dialog.create_texture.max_edge_angle.desc',
					type: 'number',
					value: remembered.max_edge_angle,
					condition: (form) => (form.type == 'template' && form.rearrange_uv && Mesh.selected.length)},
				max_island_angle: {
					label: 'dialog.create_texture.max_island_angle',
					description: 'dialog.create_texture.max_island_angle.desc',
					type: 'number',
					value: remembered.max_island_angle,
					condition: (form) => (form.type == 'template' && form.rearrange_uv && Mesh.selected.length)},
				padding: {
					label: 'dialog.create_texture.padding',
					description: 'dialog.create_texture.padding.desc',
					type: 'checkbox',
					value: remembered.padding,
					condition: (form) => (form.type == 'template' && form.rearrange_uv)},
				disable_mirror_uv: {
					label: 'dialog.create_texture.disable_mirror_uv',
					description: 'dialog.create_texture.disable_mirror_uv.desc',
					type: 'checkbox',
					value: remembered.disable_mirror_uv,
					condition: (form) => BarItems.mirror_modeling.value && BarItems.mirror_modeling.tool_config.options.mirror_uv
				},
			},
			onConfirm: function(results) {
				// 反馈#373：把这次确认的设定记下来（下一次打开按记忆预选）。颜色被关掉时
				// getResult 返回 null，此时保留上次的颜色值，只把「不启用」记下来。
				StateMemory.set('texture_create_options', {
					type: results.type,
					resolution: results.resolution,
					resolution_vec: Array.isArray(results.resolution_vec) ? results.resolution_vec.slice() : memory_defaults.resolution_vec,
					color: results.color ? String(typeof results.color.toHex8String == 'function' ? results.color.toHex8String() : results.color) : remembered.color,
					color_enabled: !!results.color,
					adjust_uv: !!results.adjust_uv,
					rearrange_uv: !!results.rearrange_uv,
					keep_uv_size: !!results.keep_uv_size,
					box_uv: !!results.box_uv,
					power: !!results.power,
					double_use: !!results.double_use,
					combine_polys: !!results.combine_polys,
					max_edge_angle: results.max_edge_angle,
					max_island_angle: results.max_island_angle,
					padding: !!results.padding,
					disable_mirror_uv: !!results.disable_mirror_uv,
				});
				results.particle = 'auto';
				if (results.type == 'blank') {
					results.resolution = results.resolution_vec;
				}
				if (results.disable_mirror_uv) {
					BarItems.mirror_modeling.tool_config.changeOptions({mirror_uv: false});
				}
				dialog.hide()
				if (Format.edit_mode && Outliner.selected.length == 0) {
					SharedActions.runSpecific('select_all', 'outliner');
				}
				TextureGenerator.addBitmap(results, callback);
				return false;
			}
		}).show()
	},
	appendToTemplateDialog() {
		let texture = Format.single_texture ? Texture.getDefault() : Texture.all[0];
		if (!texture) return;
		// 反馈#185：整份对话框参数记住上一次确认的值（箱型 UV / 2 的幂 / 保持多纹理占用 /
		// 清除未引用像素 / 合并面 / 角度阈值 / 内边距），跨对话框、跨工程、跨启动继承。
		// 「2 的幂」的缺省跟随当前贴图推算，仅在还没有记忆值时使用。
		const memory_defaults = {
			box_uv: false,
			power: Math.isPowerOfTwo(texture.width),
			double_use: true,
			clear_unreferenced: true,
			combine_polys: true,
			max_edge_angle: 45,
			max_island_angle: 45,
			padding: false,
		};
		const texture_options = {};
		const selectable_textures = Format.single_texture ? [texture] : Texture.all;
		selectable_textures.forEach(texture => {
			texture_options[texture.uuid] = texture.name;
		});
		// 社区版开关 community_texture_generator_remember_options（默认关闭）：关闭时不读上次的记忆，
		// 每次打开都用 memory_defaults（原版行为）；确认时也不写回（见下 onConfirm）。
		const remember_options = !!Settings.get('community_texture_generator_remember_options');
		if (remember_options) StateMemory.init('texture_append_template_options', 'object', {});
		let remembered = Object.assign({}, memory_defaults, (remember_options && StateMemory.texture_append_template_options) || {});
		// 社区版开关 community_texture_generator_template_thumb（默认关闭）：关闭时不把目标贴图的
		// 48×48 缩略图插进对话框（见下 onBuild / onFormChange）。
		const show_texture_preview = !!Settings.get('community_texture_generator_template_thumb');
		const preview_size = 48;
		let preview_texture;
		let preview_canvas = Interface.createElement('canvas', {
			class: 'append_template_texture_preview checkerboard',
			width: preview_size,
			height: preview_size,
		});
		let preview_context = preview_canvas.getContext('2d');
		function drawTexturePreview() {
			preview_context.clearRect(0, 0, preview_size, preview_size);
			preview_canvas.title = preview_texture ? preview_texture.name : '';
			if (!preview_texture || preview_texture.error || !preview_texture.img.complete) return;
			let image = preview_texture.img;
			let frame_count = preview_texture.frameCount || 1;
			let frame_height = image.naturalHeight / frame_count;
			if (!image.naturalWidth || !frame_height) return;
			let frame = Math.clamp(preview_texture.currentFrame || 0, 0, frame_count - 1);
			let scale = Math.min(preview_size / image.naturalWidth, preview_size / frame_height);
			let width = Math.max(1, Math.round(image.naturalWidth * scale));
			let height = Math.max(1, Math.round(frame_height * scale));
			preview_context.imageSmoothingEnabled = false;
			preview_context.drawImage(
				image, 0, frame * frame_height, image.naturalWidth, frame_height,
				(preview_size - width) / 2, (preview_size - height) / 2, width, height
			);
		}
		function handlePreviewImageUpdate() {
			drawTexturePreview();
		}
		function updateTexturePreview(texture_uuid) {
			let next_texture = selectable_textures.find(texture => texture.uuid == texture_uuid);
			if (preview_texture != next_texture) {
				if (preview_texture) {
					preview_texture.img.removeEventListener('load', handlePreviewImageUpdate);
					preview_texture.img.removeEventListener('error', handlePreviewImageUpdate);
				}
				preview_texture = next_texture;
				if (preview_texture) {
					preview_texture.img.addEventListener('load', handlePreviewImageUpdate);
					preview_texture.img.addEventListener('error', handlePreviewImageUpdate);
				}
			}
			drawTexturePreview();
		}
		var dialog = new Dialog({
			id: 'add_bitmap',
			title: tl('action.append_to_template'),
			width: 480,
			form: {
				texture:	{label: 'dialog.sequence_frames.texture', type: 'select', options: texture_options, value: texture.uuid},
				color: 		{label: 'data.color', type: 'color', colorpicker: TextureGenerator.background_color, toggle_enabled: true, toggle_default: false},
				box_uv: 	{label: 'dialog.project.uv_mode.box_uv', type: 'checkbox', value: remembered.box_uv, condition: (form) => (!Project.box_uv && Cube.all.length)},
				power: 		{label: 'dialog.create_texture.power', description: 'dialog.create_texture.power.desc', type: 'checkbox', value: remembered.power},
				double_use: {label: 'dialog.create_texture.double_use', description: 'dialog.create_texture.double_use.desc', type: 'checkbox', value: remembered.double_use},
				// 社区版开关 community_texture_generator_clear_unused（默认关闭）：关闭时该选项不出现，
				// 行为点另有守卫（见 generateTemplate 里 append_occupancy_snapshot 的启用条件）。
				clear_unreferenced: {label: 'dialog.create_texture.clear_unreferenced', description: 'dialog.create_texture.clear_unreferenced.desc', type: 'checkbox', value: remembered.clear_unreferenced, condition: () => !!Settings.get('community_texture_generator_clear_unused')},
				combine_polys: {label: 'dialog.create_texture.combine_polys', description: 'dialog.create_texture.combine_polys.desc', type: 'checkbox', value: remembered.combine_polys, condition: (form) => (Mesh.selected.length)},
				max_edge_angle: {label: 'dialog.create_texture.max_edge_angle', description: 'dialog.create_texture.max_edge_angle.desc', type: 'number', value: remembered.max_edge_angle, condition: (form) => Mesh.selected.length},
				max_island_angle: {label: 'dialog.create_texture.max_island_angle', description: 'dialog.create_texture.max_island_angle.desc', type: 'number', value: remembered.max_island_angle, condition: (form) => Mesh.selected.length},
				padding:	{label: 'dialog.create_texture.padding', description: 'dialog.create_texture.padding.desc', type: 'checkbox', value: remembered.padding},
			},
			onBuild(object) {
				if (!show_texture_preview) return;
				let texture_bar = object.querySelector('.form_bar_texture');
				if (texture_bar) texture_bar.append(preview_canvas);
				updateTexturePreview(texture.uuid);
			},
			onFormChange(result) {
				if (!show_texture_preview) return;
				updateTexturePreview(result.texture);
			},
			onClose() {
				if (preview_texture) {
					preview_texture.img.removeEventListener('load', handlePreviewImageUpdate);
					preview_texture.img.removeEventListener('error', handlePreviewImageUpdate);
				}
				preview_texture = null;
			},
			onConfirm(options) {
				let target = Format.single_texture ? Texture.getDefault() : Texture.all.find(texture => texture.uuid == options.texture);
				if (!target) return false;
				dialog.hide()
				// 只覆盖本次确认里实际出现的字段：条件隐藏的选项（无 cube / 无 mesh 时不显示、
				// 或社区版开关关闭时被隐藏）不会把已记忆的值清成 false。
				// 社区版开关 community_texture_generator_remember_options（默认关闭）：关闭时不写回，
				// 记忆值保持上一次开启期间留下的内容，下次开启后仍可用。
				if (remember_options) {
					let next = Object.assign({}, StateMemory.texture_append_template_options || {});
					for (let key of ['box_uv', 'power', 'double_use', 'clear_unreferenced', 'combine_polys', 'padding']) {
						if (options[key] !== undefined) next[key] = !!options[key];
					}
					for (let key of ['max_edge_angle', 'max_island_angle']) {
						let value = parseFloat(options[key]);
						if (!isNaN(value)) next[key] = Math.max(0, Math.min(90, value));
					}
					StateMemory.set('texture_append_template_options', next);
				}
				options.rearrange_uv = true;
				options.resolution = 16 * target.width / target.getUVWidth();
				options.texture = target;
				TextureGenerator.generateTemplate(options, target);
				return false;
			}
		}).show()
	},
	addBitmap(options, after) {
		if (typeof options !== 'object') {
			options = {}
		}
		if (!options.resolution || isNaN(options.resolution[0]) || isNaN(options.resolution[1])) {
			options.resolution = [16, 16]
		}
		if (Format.single_texture) {
			options.texture = Texture.getDefault()
		}
		var texture = new Texture({
			mode: 'bitmap',
			keep_size: true,
			name: options.name ? options.name : 'texture',
			folder: options.folder ? options.folder : 'block',
			use_as_default: Format.single_texture_default && Outliner.selected.length == Outliner.elements.length
		})
		if (texture.use_as_default) {
			Texture.all.forEach(t => t.use_as_default = false);
		}
		function makeTexture(dataUrl) {
			texture.fromDataURL(dataUrl).add(false).select()
			switch (options.particle) {
				case 'auto':
				texture.fillParticle();
				break;
				case true:
				texture.enableParticle();
				break;
			}
			if (typeof after === 'function') {
				after(texture)
			}
			if (options.type == 'blank') {
				if (options.adjust_uv_from) {
					// 「按贴图尺寸调整 UV」：按新旧分辨率比例缩放现有元素的 UV，
					// 并提前同步工程 UV 尺寸，保证 finishEdit 的 uv_mode 快照是最终值
					let scaled_elements = TextureGenerator.adjustUVToTexture(options.resolution[0], options.resolution[1], options.adjust_uv_from);
					Project.texture_width = options.resolution[0];
					Project.texture_height = options.resolution[1];
					Undo.finishEdit('Create blank texture', {
						textures: [texture],
						selected_texture: true,
						bitmap: true,
						elements: scaled_elements,
						uv_only: true,
						uv_mode: true
					})
				} else {
					Undo.finishEdit('Create blank texture', {textures: [texture], selected_texture: true, bitmap: true})
				}
			}
			return texture;
		}
		if (options.type == 'template') {
			TextureGenerator.generateTemplate(options, makeTexture);
		} else if (options.type == 'color_map') {
			TextureGenerator.generateColorMapTemplate(options, makeTexture);
		} else {
			if (options.adjust_uv && Outliner.elements.some(el => el.faces)) {
				// initEdit 之后再按 Outliner.elements 现查元素，避免快照替换引用
				let ref_texture = Texture.getDefault();
				options.adjust_uv_from = [Project.getUVWidth(ref_texture), Project.getUVHeight(ref_texture)];
				Undo.initEdit({
					textures: [],
					selected_texture: true,
					elements: Outliner.elements.filter(el => el.faces),
					uv_only: true,
					uv_mode: true
				})
			} else {
				Undo.initEdit({textures: [], selected_texture: true})
			}
			TextureGenerator.generateBlank(options.resolution[1], options.resolution[0], options.color, makeTexture);
		}
	},
	generateBlank(height, width, color, cb) {
		var canvas = document.createElement('canvas')
		canvas.width = width;
		canvas.height = height;
		var ctx = canvas.getContext('2d')

		if (color) {
			ctx.fillStyle = new tinycolor(color).toRgbString();
			ctx.fillRect(0, 0, width, height);
		}
		let texture = cb(canvas.toDataURL());
		texture.uv_width = width;
		texture.uv_height = height;
		if (Format.per_texture_uv_size) {
			Project.texture_width = width;
			Project.texture_height = height;
		}
		return texture;
	},
	//constructors
	boxUVCubeTemplate: class BoxUVCubeTemplate {
		constructor(obj, min_size) {
			// 箱型 UV 模板尺寸向下取整（floor），与 cube.js size('box_uv') 一致
			this.x = Math.floor(obj.size(0, false) + 1e-6) || min_size;
			this.y = Math.floor(obj.size(1, false) + 1e-6) || min_size;
			this.z = Math.floor(obj.size(2, false) + 1e-6) || min_size;
			this.posx = obj.uv_offset[0];
			this.posy = obj.uv_offset[1];
			this.obj = obj;
			this.template_size = (this.z + this.y) + (this.z + this.x)*2;

			this.height = this.z + this.y;
			this.width = 2* (this.x + this.z);
			return this;
		}
	},
	boxUVdrawTemplateRectangle(border_color, color, face, coords, texture, canvas, res_multiple) {
		if (typeof background_color === 'string') {
			border_color = background_color
			color = undefined
		}
		if (!res_multiple) res_multiple = canvas.width / Project.getUVWidth(texture);
		let ctx = canvas.getContext('2d');
		ctx.fillStyle = border_color;
		ctx.fillRect(
			coords.x*res_multiple,
			coords.y*res_multiple,
			coords.w*res_multiple,
			coords.h*res_multiple
		)
		if (coords.w*res_multiple > 2 && coords.h*res_multiple > 2) {
			if (color == null) {
				ctx.clearRect(
					coords.x * res_multiple + 1,
					coords.y * res_multiple + 1,
					coords.w * res_multiple - 2,
					coords.h * res_multiple - 2
				)
			} else if (color) {
				ctx.fillStyle = color
				ctx.fillRect(
					coords.x * res_multiple + 1,
					coords.y * res_multiple + 1,
					coords.w * res_multiple - 2,
					coords.h * res_multiple - 2
				)
			}
		}
	},
	boxUVdrawTexture(face, coords, texture, canvas, res_multiple) {
		if (!Format.single_texture) {
			if (face.texture === undefined || face.texture === null) return false;
			texture = face.getTexture()
		}
		if (!texture || !texture.img) return false;

		var ctx = canvas.getContext('2d');
		ctx.save()
		var uv = face.uv.slice();

		if (face.direction === 'up') {
			uv = [uv[2], uv[3], uv[0], uv[1]]
		} else if (face.direction === 'down') {
			uv = [uv[2], uv[1], uv[0], uv[3]]
		}

		var src = getRectangle(uv[0], uv[1], uv[2], uv[3])
		var flip = [
			uv[0] > uv[2] ? -1 : 1,
			uv[1] > uv[3] ? -1 : 1
		]
		if (flip[0] + flip[1] < 1) {
			ctx.scale(flip[0], flip[1])
		}
		if (face.rotation) {
			ctx.rotate(Math.degToRad(face.rotation))
			let rot = face.rotation

			if (rot <= 180) flip[1] *= -1;
			if (rot >= 180) flip[0] *= -1;
			
			while (rot > 0) {
				[coords.x, coords.y] = [coords.y, coords.x];
				[coords.w, coords.h] = [coords.h, coords.w];
				rot -= 90;
			}
		}
		ctx.imageSmoothingEnabled = false;
		let old_factor_x = (Format.per_texture_uv_size ? texture.getUVWidth() : TextureGenerator.old_project_resolution[0]) / texture.img.naturalWidth;
		let old_factor_y = (Format.per_texture_uv_size ? texture.getUVHeight() : TextureGenerator.old_project_resolution[1]) / texture.img.naturalHeight;
		ctx.drawImage(
			texture.img,
			src.ax / old_factor_x,
			src.ay / old_factor_y,
			src.x  / old_factor_x,
			src.y  / old_factor_y,
			coords.x*res_multiple*flip[0],
			coords.y*res_multiple*flip[1],
			coords.w*res_multiple*flip[0],
			coords.h*res_multiple*flip[1]
		)
		ctx.restore()
		return true;
	},
	paintCubeBoxTemplate(cube, texture, canvas, template, transparent, res_multiple) {

		if (!template) {
			template = new TextureGenerator.boxUVCubeTemplate(cube, cube.box_uv ? 0 : 1);
		}
		
		for (var face in TextureGenerator.face_data) {
			let d = TextureGenerator.face_data[face] ?? TextureGenerator.face_data.south;
			let previous_texture = cube.faces[face].getTexture()

			if (previous_texture) {
				let success = TextureGenerator.boxUVdrawTexture(cube.faces[face], d.place(template), texture, canvas, res_multiple);
				if (success) continue;
			}

			if (face == 'west' && cube.size(0) == 0) continue;
			if (face == 'down' && cube.size(1) == 0) continue;
			if (face == 'south' && cube.size(2) == 0) continue;
			
			TextureGenerator.boxUVdrawTemplateRectangle(d.c1, transparent ? null : d.c2, cube.faces[face], d.place(template), texture, canvas, res_multiple)
		}

		if (template && template.duplicates) {
			template.duplicates.forEach(t_2 => {
				t_2.obj.uv_offset[0] = cube.uv_offset[0];
				t_2.obj.uv_offset[1] = cube.uv_offset[1];
				if (t_2.obj !== cube) {
					t_2.obj.mirror_uv = t_2.obj.mirror_uv != cube.mirror_uv;
				}
			})
		}

		if (!cube.box_uv) {
			var size = cube.size(undefined, 'box_uv');
			size.forEach((n, i) => {
				size[i] = n;
			})
			
			var face_list = [   
				{face: 'north', fIndex: 10,	from: [size[2], size[2]],			 	size: [size[0],  size[1]]},
				{face: 'east', fIndex: 0,	from: [0, size[2]],				   		size: [size[2],  size[1]]},
				{face: 'south', fIndex: 8,	from: [size[2]*2 + size[0], size[2]], 	size: [size[0],  size[1]]},
				{face: 'west', fIndex: 2,	from: [size[2] + size[0], size[2]],   	size: [size[2],  size[1]]},
				{face: 'up', fIndex: 4,		from: [size[2]+size[0], size[2]],	 	size: [-size[0], -size[2]]},
				{face: 'down', fIndex: 6,	from: [size[2]+size[0]*2, 0],		 	size: [-size[0], size[2]]}
			]
			face_list.forEach(function(f) {
				cube.faces[f.face].uv[0] = (f.from[0]		   + Math.floor(cube.uv_offset[0]+0.0000001)) / res_multiple;
				cube.faces[f.face].uv[1] = (f.from[1]		   + Math.floor(cube.uv_offset[1]+0.0000001)) / res_multiple;
				cube.faces[f.face].uv[2] = (f.from[0]+f.size[0]+ Math.floor(cube.uv_offset[0]+0.0000001)) / res_multiple;
				cube.faces[f.face].uv[3] = (f.from[1]+f.size[1]+ Math.floor(cube.uv_offset[1]+0.0000001)) / res_multiple;
				cube.faces[f.face].rotation = 0;
			})
		}
	},
	//Face Template
	/**
	 * 异步生成任务计数（反馈#365）：模板贴图生成是异步的（等贴图解码 + 逐面绘制），且不经
	 * undo 事务，宏回放原先只能靠固定延时猜——大模型上「创建材质」还没画完就被下一步打断。
	 * 宏回放读这个计数等它真正做完。
	 */
	pending_generations: 0,
	trackAsyncGeneration(promise) {
		this.pending_generations++;
		let done = () => { this.pending_generations = Math.max(0, this.pending_generations - 1); };
		Promise.resolve(promise).then(done, done);
		return promise;
	},
	generateTemplate(options, makeTexture) {
		return this.trackAsyncGeneration(this._generateTemplate(options, makeTexture));
	},
	async _generateTemplate(options, makeTexture) {
		let res_multiple;
		let background_color = options.color;
		let new_resolution = [];
		let box_uv_templates = [];
		let doubles = {};
		let avg_size = 0;

		let vec1 = new THREE.Vector3(),
			vec2 = new THREE.Vector3(),
			vec3 = new THREE.Vector3(),
			vec4 = new THREE.Vector3();

		let face_list = [];
		let double_use_faces = {};
		let element_list = ((Format.single_texture && typeof makeTexture == 'function') ? Outliner.elements : Outliner.selected);
		element_list = element_list.filter(el => {
			return (el.getTypeBehavior('cube_faces') || el instanceof Mesh) && el.visibility;
		});
		// 编号46（竞态）：扫描（faceRect 读 tex.width）与绘制（drawCubeTexture 读 img.naturalWidth）
		// 之间有 await 让出；源贴图若仍在解码，岛尺寸/源采样会基于 0 尺寸计算 → 偶发漂移/空岛。
		// 先等所有涉及贴图解码完成（失败/超时则放行，由绘制端兜底回退模板色块）
		{
			let involved = new Set();
			element_list.forEach(el => {
				if (!el.faces) return;
				for (let fkey in el.faces) {
					let t = el.faces[fkey].getTexture();
					if (t instanceof Texture) involved.add(t);
				}
			});
			if (makeTexture instanceof Texture) involved.add(makeTexture);
			await Promise.all([...involved].map(t => new Promise(resolve => {
				if (!t.img || (t.width > 0 && t.img.complete && t.img.naturalWidth > 0)) return resolve();
				let done = false;
				let finish = () => { if (!done) { done = true; resolve(); } };
				t.img.addEventListener('load', finish, {once: true});
				t.img.addEventListener('error', finish, {once: true});
				setTimeout(finish, 15000);
			})));
		}
		// options.resolution 可能是在图片尚未解码时计算的 0/NaN；等待完成后才能取到可靠值。
		// 反馈#404：回退口径改成「可用贴图反推 → 工程纹理规格」（见 getDefaultPixelDensity），
		// 且创建新贴图（makeTexture 是回调）时同样回退——原先只在向模板追加时才回退，创建路径会留下 0/NaN 密度。
		if (!(Number(options.resolution) > 0)) {
			options.resolution = TextureGenerator.getDefaultPixelDensity(makeTexture instanceof Texture ? makeTexture : null);
		}
		res_multiple = options.resolution / 16;
		function faceRect(cube, face_key, tex, x, y, face_old_pos_id) {
			this.cube = cube;
			this.face = cube.faces[face_key];
			if (options.rearrange_uv) {
				this.mirror_x = Math.sign(this.face.uv_size[0]);
				this.mirror_y = Math.sign(this.face.uv_size[1]);
				this.rotation = this.face.rotation;
				// 反馈#420：岛尺寸与写回 UV 矩形一律按「未旋转几何」计算，不再按 rotation 做宽高互换。
				// 原实现按 rotation 互换：首建得到旋转后的 H×W 岛，而 applyUV 会把 rotation 归零，
				// 再建时 rotation 已是 0 得到 W×H 岛 → 首建 ≠ 再建（用户看到「长宽弄反、再建一次就正常」）。
				// 面上看到的贴图方向由绘制端 drawCubeTexture 的交换 + rotate 负责，那里保持不变。
				// 本节所有尺寸均为新贴图的 UV 单位（res_multiple = 像素/UV单位），
				// 岛尺寸对齐到新贴图的像素网格（默认分支四舍五入 #75，uv_lock 分支向上覆盖原像素域）
				// 反馈#155：保留当前 UV 大小——岛尺寸取该面现有 UV 矩形（对齐新贴图像素网格），
				// 只重新排列位置，不按方块面尺寸重算 UV。逻辑与 uv_lock 分支一致。
				// 社区版开关 community_texture_generator_keep_uv（默认关闭）：关闭时即使对话框里残留
				// options.keep_uv_size，也按原版重算 UV 大小（不保留当前 UV 大小）。
				// 社区版开关 community_uv_lock_size（默认关闭）：关闭时元素/面上的 uv_lock 标记一律不生效，
				// 即不保留 UV 大小范围（回到原版重算 UV 的行为）。
				let uv_lock_enabled = !!Settings.get('community_uv_lock_size');
				if ((uv_lock_enabled && (cube.uv_lock || this.face.uv_lock)) || (options.keep_uv_size && Settings.get('community_texture_generator_keep_uv'))) {
					// 锁定（编号65）：不改变 UV 大小范围——岛尺寸由面 UV 实际覆盖的像素域决定，
					// 保留分数 extent 与部分覆盖的边缘像素列，避免重建后贴图漂移（编号46）
					let fx = (tex instanceof Texture && tex.getUVWidth()) ? tex.width / tex.getUVWidth() : 1;
					let fy = (tex instanceof Texture && tex.getUVHeight()) ? tex.height / tex.getUVHeight() : 1;
					let u0 = Math.min(this.face.uv[0], this.face.uv[2]);
					let v0 = Math.min(this.face.uv[1], this.face.uv[3]);
					let ew = Math.abs(this.face.uv[2] - this.face.uv[0]);
					let eh = Math.abs(this.face.uv[3] - this.face.uv[1]);
					let span_u = (Math.ceil((u0 + ew) * fx - 1e-6) - Math.floor(u0 * fx + 1e-6)) / fx;
					let span_v = (Math.ceil((v0 + eh) * fy - 1e-6) - Math.floor(v0 * fy + 1e-6)) / fy;
					let align_u = (u0 - Math.floor(u0 * fx + 1e-6) / fx);
					let align_v = (v0 - Math.floor(v0 * fy + 1e-6) / fy);
					this.width  = Math.ceil(span_u * res_multiple - 1e-6) / res_multiple;
					this.height = Math.ceil(span_v * res_multiple - 1e-6) / res_multiple;
					// 写回 UV 时保持原分数对齐与 extent（align 为 UV 矩形相对岛左上角的右/下偏移，≥0）
					this.align_x = align_u;
					this.align_y = align_v;
					this.extent_w = ew;
					this.extent_h = eh;
				} else {
					// 默认（编号58/64/69/70/#75）：UV 大小自适应方块面实际尺寸——岛尺寸 = 面尺寸四舍五入到
					// 像素网格（6.4→6、6.5→7；+1e-6 使浮点噪声的 x.4999999 按显示的 x.5 进位）；
					// 写回 UV extent 不设（applyUV 回退为岛尺寸，整数、填满整个岛，与原版行为一致）：
					// 绘制目标是整个岛，UV 必须覆盖整个岛；分数 extent 只引用岛的前段，
					// 会在新建时产生分数 UV + 死边距（编号69），重建降采样时边缘列被挤出 UV 域导致丢线/错位（编号70）
					// 宽高取未旋转几何的面尺寸（反馈#420：不随 rotation 互换）
					let w_units = Math.abs(x);
					let h_units = Math.abs(y);
					// 钳制先于取整（与上游一致）：不足 1 像素的非零面直接占 1 像素（0.4→1），其余四舍五入
					let w_px = w_units * res_multiple;
					let h_px = h_units * res_multiple;
					this.width  = ((w_px >= 0.01 && w_px < 1) ? 1 : Math.round(w_px + 1e-6)) / res_multiple;
					this.height = ((h_px >= 0.01 && h_px < 1) ? 1 : Math.round(h_px + 1e-6)) / res_multiple;
					this.align_x = 0;
					this.align_y = 0;
				}
				if (this.width  >= 0.01 / res_multiple && this.width  < 1 / res_multiple) this.width  = 1 / res_multiple;
				if (this.height >= 0.01 / res_multiple && this.height < 1 / res_multiple) this.height = 1 / res_multiple;
			} else {
				this.posx = this.face.uv[0], this.face.uv[0+2];
				this.posy = this.face.uv[1], this.face.uv[1+2];
				this.width = this.face.uv[0+2] - this.face.uv[0];
				this.height = this.face.uv[1+2] - this.face.uv[1];
			}
			this.size = this.width * this.height;
			this.face_key = face_key;
			this.texture = tex
			this.face_old_pos_id = face_old_pos_id;
		}
		function faceOldPositionIdentifier(face) {
			let uv_id = '';
			if (face instanceof MeshFace) {
				let vertex_identifiers = face.vertices.map(vkey => {
					return Math.roundTo(face.uv[vkey][0], 4) + 'x' + Math.roundTo(face.uv[vkey][1], 4);
				})
				vertex_identifiers.sort(sort_collator.compare);
				uv_id = vertex_identifiers.join(',');
			} else if (face.uv instanceof Array) {
				let absolute_uv = face.uv.slice();
				for (let i = 0; i < 2; i++) {
					if (absolute_uv[i] > absolute_uv[i+2]) {
						absolute_uv[i] = absolute_uv[i+2];
						absolute_uv[i+2] = face.uv[i];
					}
				}
				uv_id = absolute_uv.map(v => Math.roundTo(v, 4)).join(',');
			}
			let texture = face.getTexture();
			return uv_id + ':' + (texture ? texture.uuid : 'blank');
		}

		let cancelled = false;
		const progress_dialog = new Dialog('generate_template_progress', {
			title: 'action.create_texture',
			cancel_on_click_outside: false,
			progress_bar: {},
			buttons: ['dialog.cancel'],
			onCancel() {
				Undo.cancelEdit(false);
				cancelled = true;
				Blockbench.setProgress();
			}
		});
		progress_dialog.show();

		let last_timeout = performance.now();
		async function setProgress(progress) {
			Blockbench.setProgress(progress);
			progress_dialog.progress_bar.setProgress(progress ?? 0);
			await new Promise(resolve => setTimeout(resolve, 1));
			last_timeout = performance.now();
		}

		Undo.initEdit({
			textures: makeTexture instanceof Texture ? [makeTexture] : [],
			elements: element_list,
			uv_only: true,
			bitmap: true,
			selected_texture: true,
			uv_mode: true
		})

		// MARK: Compute UV requirements from elements
		element_list.forEach(element => {
			let mirror_modeling_duplicate = BarItems.mirror_modeling.value && MirrorModeling.cached_elements[element.uuid] && MirrorModeling.cached_elements[element.uuid].is_copy;
			if (options.disable_mirror_uv == true || BarItems.mirror_modeling.tool_config.options.mirror_uv == false) mirror_modeling_duplicate = false;
			if (mirror_modeling_duplicate) return;
			if (element.getTypeBehavior('cube_faces')) {
				if ((element.box_uv || options.box_uv) && element.getTypeBehavior('support_box_uv')) {
					element.box_uv = true;
					for (let fkey in element.faces) {
						element.faces[fkey].rotation = 0;
					}
					
					let template = new TextureGenerator.boxUVCubeTemplate(element, element.box_uv ? 0 : 1);
					// 编号65：锁定的方块在新建/追加贴图时不改变 UV 位置（box UV 的范围由尺寸决定，位置即 uv_offset）
					// 社区版开关 community_uv_lock_size 关闭时忽略该标记（模板照常重算 UV）
					if (Settings.get('community_uv_lock_size') && element.uv_lock) template.locked = true;
	
					if (options.double_use && Texture.all.length) {
						let double_key = [...element.uv_offset, ...element.size(undefined, 'box_uv'), ].join('_')
						if (doubles[double_key]) {
							// improve chances that original is not mirrored
							if (doubles[double_key][0].obj.mirror_uv && !element.mirror_uv) {
								box_uv_templates[box_uv_templates.indexOf(doubles[double_key][0])] = template;
								doubles[double_key].splice(0, 0, template)
							} else {
								doubles[double_key].push(template)
							}
							doubles[double_key][0].duplicates = doubles[double_key];
							return;
						} else {
							doubles[double_key] = [template]
						}
					}
					box_uv_templates.push(template)
					avg_size += box_uv_templates[box_uv_templates.length-1].template_size
					
				} else {
					for (let fkey in element.faces) {
						let face = element.faces[fkey];
						let tex = face.getTexture();
						if (tex !== null) {
							let face_old_pos_id;
							if (tex instanceof Texture) {
								face_old_pos_id = faceOldPositionIdentifier(face);
								if (!double_use_faces[face_old_pos_id]) double_use_faces[face_old_pos_id] = [];
								double_use_faces[face_old_pos_id].push([element, face]);
							}
							let x = 0;
							let y = 0;
							switch (fkey) {
								case 'north': x = element.size(0); y = element.size(1); break;
								case 'east':  x = element.size(2); y = element.size(1); break;
								case 'south': x = element.size(0); y = element.size(1); break;
								case 'west':  x = element.size(2); y = element.size(1); break;
								case 'up':	  x = element.size(0); y = element.size(2); break;
								case 'down':  x = element.size(0); y = element.size(2); break;
								default: x = element.size[0]; y = element.size[1]; break;
							}
							let face_rect = new faceRect(element, fkey, tex, x, y, face_old_pos_id);
							face_list.push(face_rect);
						}
					}
				}
			} else {
				let mesh = element;
				let face_groups = [];
				for (let fkey in mesh.faces) {
					let face = mesh.faces[fkey];
					if (face.vertices.length < 3) continue;
					
					let face_old_pos_id;
					if (face.getTexture() instanceof Texture) {
						face_old_pos_id = faceOldPositionIdentifier(face);
						if (!double_use_faces[face_old_pos_id]) double_use_faces[face_old_pos_id] = [];
						double_use_faces[face_old_pos_id].push([element, face]);
					}

					if (makeTexture instanceof Texture && BarItems.selection_mode.value !== 'object' && !face.isSelected(fkey)) continue;
					face_groups.push({
						type: 'face_group',
						mesh,
						faces: [face],
						keys: [fkey],
						face_old_pos_id,
						edges: new Map(),
						normal: face.getNormal(true),
						vertex_uvs: {},
						texture: face.getTexture()
					})
				}
				function getEdgeLength(edge) {
					let edge_vertices = edge.map(vkey => mesh.vertices[vkey]);
					return Math.sqrt(
						Math.pow(edge_vertices[1][0] - edge_vertices[0][0], 2) +
						Math.pow(edge_vertices[1][1] - edge_vertices[0][1], 2) +
						Math.pow(edge_vertices[1][2] - edge_vertices[0][2], 2)
					)
				}
				// Sort straight faces first
				function getNormalStraightness(normal) {
					let absolute = normal.map(Math.abs);
					return (
						(absolute[0] < 0.5 ? absolute[0] : (1-absolute[0]))*1.6 +
						(absolute[1] < 0.5 ? absolute[1] : (1-absolute[1])) +
						(absolute[2] < 0.5 ? absolute[2] : (1-absolute[2]))
					)
				}
				face_groups.sort((a, b) => {
					return getNormalStraightness(a.normal) - getNormalStraightness(b.normal);
				})
				let processed_faces = [];

				function projectFace(face, fkey, face_group, connection) {
					// Project vertex coords onto plane
					let {vertex_uvs} = face_group;
					let normal_vec = vec1.fromArray(face.getNormal(true));
					let plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
						normal_vec,
						vec2.fromArray(mesh.vertices[face.vertices[0]])
					)
					let sorted_vertices = face.getSortedVertices();
					let rot = cameraTargetToRotation([0, 0, 0], normal_vec.toArray());
					let e = new THREE.Euler(Math.degToRad(rot[1] - 90), Math.degToRad(rot[0] + 180), 0);

					let face_vertex_uvs = {};

					face.vertices.forEach(vkey => {
						let coplanar_pos = plane.projectPoint(vec3.fromArray(mesh.vertices[vkey]), vec4);
						coplanar_pos.applyEuler(e);
						face_vertex_uvs[vkey] = [
							Math.roundTo(coplanar_pos.x, 4),
							Math.roundTo(coplanar_pos.z, 4),
						]
					})

					if (connection) {
						// Rotate to connect to previous face
						let other_face_vertex_uvs = vertex_uvs[connection.fkey];
						let uv_hinge = face_vertex_uvs[connection.edge[0]];
						let uv_latch = face_vertex_uvs[connection.edge[1]];
						let uv_lock = other_face_vertex_uvs[connection.edge[1]];

						// Join hinge
						let offset = uv_hinge.slice().V2_subtract(other_face_vertex_uvs[connection.edge[0]]);
						for (let vkey in face_vertex_uvs) {
							face_vertex_uvs[vkey].V2_subtract(offset);
						}

						// Join latch
						uv_hinge = uv_hinge.slice();
						let angle = Math.atan2(
							uv_hinge[0] - uv_latch[0],
							uv_hinge[1] - uv_latch[1],
						) - Math.atan2(
							uv_hinge[0] - uv_lock[0],
							uv_hinge[1] - uv_lock[1],
						);
						let s = Math.sin(angle);
						let c = Math.cos(angle);
						for (let vkey in face_vertex_uvs) {
							let point = face_vertex_uvs[vkey].slice().V2_subtract(uv_hinge);
							face_vertex_uvs[vkey][0] = point[0] * c - point[1] * s;
							face_vertex_uvs[vkey][1] = point[0] * s + point[1] * c;
							face_vertex_uvs[vkey].V2_add(uv_hinge);
						}

						// Check overlap
						function isSameUVVertex(point_a, point_b) {
							return (Math.epsilon(point_a[0], point_b[0], 0.1)
								 && Math.epsilon(point_a[1], point_b[1], 0.1))
						}
						let i = -1;
						for (let other_face of face_group.faces) {
							i++;
							if (other_face == connection.face) continue;
							let other_fkey = face_group.keys[i];
							let sorted_vertices_b = other_face.getSortedVertices();
							let l1 = 0;
							for (let vkey_1_a of sorted_vertices) {
								let vkey_1_b = sorted_vertices[l1+1] || sorted_vertices[0]
								let l2 = 0;
								for (let vkey_2_a of sorted_vertices_b) {
									let vkey_2_b = sorted_vertices_b[l2+1] || sorted_vertices_b[0];

									if (intersectLines(
										face_vertex_uvs[vkey_1_a],
										face_vertex_uvs[vkey_1_b],
										face_group.vertex_uvs[other_fkey][vkey_2_a],
										face_group.vertex_uvs[other_fkey][vkey_2_b]
									)) {
										if (
											!isSameUVVertex(face_vertex_uvs[vkey_1_a], face_group.vertex_uvs[other_fkey][vkey_2_a]) &&
											!isSameUVVertex(face_vertex_uvs[vkey_1_a], face_group.vertex_uvs[other_fkey][vkey_2_b]) &&
											!isSameUVVertex(face_vertex_uvs[vkey_1_b], face_group.vertex_uvs[other_fkey][vkey_2_a]) &&
											!isSameUVVertex(face_vertex_uvs[vkey_1_b], face_group.vertex_uvs[other_fkey][vkey_2_b])
										) {
											return false;
										}
									}
									l2++;
								}
								l1++;
							}
						}
					}

					face_group.vertex_uvs[fkey] = face_vertex_uvs;
					return true;
				}
	
				if (options.combine_polys) {
					face_groups.slice().forEach((face_group) => {
						if (!face_groups.includes(face_group)) return;

						function growFromFaces(faces) {
							let perimeter = {};
							for (let fkey in faces) {
								let face = faces[fkey];
								let face_connection_count = 0;
								processed_faces.push(face);
								let face_normal = face.getNormal(true);
								[2, 0, 3, 1].forEach(i => {
									if (!face.vertices[i]) return;
									let other_face_match = face.getAdjacentFace(i);
									let edge = other_face_match && face.vertices.filter(vkey => other_face_match.face.vertices.includes(vkey));
									if (other_face_match && edge.length == 2 && !face_group.faces.includes(other_face_match.face) && !processed_faces.includes(other_face_match.face)) {
										let other_face = other_face_match.face;
										let other_face_group = face_groups.find(group => group.faces[0] == other_face);
										if (!other_face_group) return;
										let seam = mesh.getSeam(other_face_match.edge);
										if (seam === 'divide') return;
										if (seam !== 'join') {

											let angle = face.getAngleTo(other_face);
											if (angle > (options.max_edge_angle||36)) return;

											let angle_total = face_group.faces[0].getAngleTo(other_face);
											if (angle_total > (options.max_island_angle||45)) return;

											let edge_length = getEdgeLength(other_face_match.edge);
											if (edge_length < 2.2 && face_connection_count >= 2) return;

											let other_face_normal = other_face.getNormal(true);
											if (Math.abs(other_face_normal[0]) > 0.04 &&
												Math.epsilon(face_normal[0], -other_face_normal[0], 0.04) &&
												Math.epsilon(face_normal[1], other_face_normal[1], 0.04) &&
												Math.epsilon(face_normal[2], other_face_normal[2], 0.04)
											) return;
										}
										let projection_success = projectFace(other_face, other_face_match.key, face_group, {face, fkey, edge});
										if (!projection_success) return;

										face_group.faces.push(other_face);
										face_group.keys.push(other_face_match.key);
										face_groups.remove(other_face_group);
										perimeter[other_face_match.key] = other_face;
										face_connection_count++;
									}
								})
							}
							if (Object.keys(perimeter).length) growFromFaces(perimeter);
						}
						projectFace(face_group.faces[0], face_group.keys[0], face_group);
						growFromFaces({[face_group.keys[0]]: face_group.faces[0]});
					});
				} else {
					face_groups.forEach(face_group => {
						face_group.faces.forEach((face, i) => {
							let fkey = face_group.keys[i];
							projectFace(face, fkey, face_group);
						})
					})
				}
	
				face_groups.forEach(face_group => {
					let {vertex_uvs} = face_group;

					// Rotate UV to match corners
					if (face_group.faces.length == 1) {
						let rotation_angles = {};
						let precise_rotation_angle = {};
						face_group.faces.forEach((face, i) => {
							let fkey = face_group.keys[i];
							let vertices = face.getSortedVertices();
							vertices.forEach((vkey, i) => {
								let vkey2 = vertices[i+1] || vertices[0];
								let edge_length = getEdgeLength([vkey, vkey2]);
								let rot = Math.atan2(
									vertex_uvs[fkey][vkey2][0] - vertex_uvs[fkey][vkey][0],
									vertex_uvs[fkey][vkey2][1] - vertex_uvs[fkey][vkey][1],
								)
								let snap = 2;
								rot = (Math.radToDeg(rot) + 360) % 90;
								let rounded
								let last_difference = snap;
								for (let rounded_angle in precise_rotation_angle) {
									let precise = precise_rotation_angle[rounded_angle];
									if (Math.abs(rot - precise) < last_difference) {
										last_difference = Math.abs(rot - precise);
										rounded = rounded_angle;
									}
								}
								if (!rounded) rounded = Math.round(rot / snap) * snap;
								if (rotation_angles[rounded]) {
									rotation_angles[rounded] += edge_length;
								} else {
									rotation_angles[rounded] = edge_length;
									precise_rotation_angle[rounded] = rot;
								}
							})
						})
						let angles = Object.keys(rotation_angles).map(k => parseInt(k));
						angles.sort((a, b) => {
							let diff = rotation_angles[b] - rotation_angles[a];
							if (diff) {
								return diff;
							} else {
								return a < b ? -1 : 1;
							}
						})
						if (rotation_angles[angles[0]] > 1) {
							let angle = Math.degToRad(precise_rotation_angle[angles[0]]);
							let s = Math.sin(angle);
							let c = Math.cos(angle);
							for (let fkey in vertex_uvs) {
								for (let vkey in vertex_uvs[fkey]) {
									let point = vertex_uvs[fkey][vkey].slice();
									vertex_uvs[fkey][vkey][0] = point[0] * c - point[1] * s;
									vertex_uvs[fkey][vkey][1] = point[0] * s + point[1] * c;
								}
							}
						}
					}
	
					// Define UV bounding box
					let min_x = Infinity;
					let min_z = Infinity;
					for (let fkey in vertex_uvs) {
						for (let vkey in vertex_uvs[fkey]) {
							min_x = Math.min(min_x, vertex_uvs[fkey][vkey][0]);
							min_z = Math.min(min_z, vertex_uvs[fkey][vkey][1]);
						}
					}
					for (let fkey in vertex_uvs) {
						for (let vkey in vertex_uvs[fkey]) {
							vertex_uvs[fkey][vkey][0] -= min_x;
							vertex_uvs[fkey][vkey][1] -= min_z;
						}
					}
	
					// Round
					if (face_group.faces.length == 1 && face_group.faces[0].vertices.length == 4) {
						let sorted_vertices = face_group.faces[0].getSortedVertices();
						sorted_vertices.forEach((vkey, vi) => {
							let vkey2 = sorted_vertices[vi+1] || sorted_vertices[0];
							let vkey0 = sorted_vertices[vi-1] || sorted_vertices.last();
							let snap = res_multiple;
							let vertex_uvs_1 = vertex_uvs[face_group.keys[0]];
	
							if (Math.epsilon(vertex_uvs_1[vkey][0], vertex_uvs_1[vkey2][0], 0.001)) {
								let min = vertex_uvs_1[vkey][0] > vertex_uvs_1[vkey0][0] ? 1 : 0;
								vertex_uvs_1[vkey][0] = vertex_uvs_1[vkey2][0] = Math.round(Math.max(min, vertex_uvs_1[vkey][0] * snap)) / snap;
							}
							if (Math.epsilon(vertex_uvs_1[vkey][1], vertex_uvs_1[vkey2][1], 0.001)) {
								let min = vertex_uvs_1[vkey][1] > vertex_uvs_1[vkey0][1] ? 1 : 0;
								vertex_uvs_1[vkey][1] = vertex_uvs_1[vkey2][1] = Math.round(Math.max(min, vertex_uvs_1[vkey][1] * snap)) / snap;
							}
						})
					}
	
	
					let max_x = -Infinity;
					let max_z = -Infinity;
					for (let fkey in vertex_uvs) {
						for (let vkey in vertex_uvs[fkey]) {
							max_x = Math.max(max_x, vertex_uvs[fkey][vkey][0]);
							max_z = Math.max(max_z, vertex_uvs[fkey][vkey][1]);
						}
					}
					// Center island if it faces front of back
					if (Math.epsilon(face_group.normal[0], 0, 0.08)) {
						let offset_x = (Math.ceil(max_x*res_multiple)/res_multiple - max_x) / 2;
						for (let fkey in vertex_uvs) {
							for (let vkey in vertex_uvs[fkey]) {
								vertex_uvs[fkey][vkey][0] += offset_x;
							}
						}
					}
					// ... or on the side
					else if (Math.epsilon(face_group.normal[2], 0, 0.05)) {
						let offset_x = (Math.ceil(max_x*res_multiple)/res_multiple - max_x) / 2;
						for (let fkey in vertex_uvs) {
							for (let vkey in vertex_uvs[fkey]) {
								vertex_uvs[fkey][vkey][0] += offset_x;
							}
						}
					}
					// Or align right if face points to right side of model
					else if ((face_group.normal[0] > 0) != (face_group.normal[2] < 0)) {
						for (let fkey in vertex_uvs) {
							for (let vkey in vertex_uvs[fkey]) {
								vertex_uvs[fkey][vkey][0] += Math.ceil(max_x*res_multiple)/res_multiple - max_x;
							}
						}
					}
					// Align bottom if face points downwards
					if (face_group.normal[1] < 0) {
						for (let fkey in vertex_uvs) {
							for (let vkey in vertex_uvs[fkey]) {
								vertex_uvs[fkey][vkey][1] += Math.ceil(max_z*res_multiple)/res_multiple - max_z;
							}
						}
					}
					face_group.posx = 0;
					face_group.posy = 0;
					face_group.vertex_uvs = vertex_uvs;
					face_group.width = max_x;
					face_group.height = max_z;
					face_group.size = max_x * max_z;

					let axis = [0, 1, 2].sort((a, b) => {
						return Math.abs(face_group.normal[b]) - Math.abs(face_group.normal[a]) - 0.0001
					})[0]
					if (axis == 0 && face_group.normal[0] >= 0) face_group.face_key = 'east';
					if (axis == 0 && face_group.normal[0] <= 0) face_group.face_key = 'west';
					if (axis == 1 && face_group.normal[1] >= 0) face_group.face_key = 'up';
					if (axis == 1 && face_group.normal[1] <= 0) face_group.face_key = 'down';
					if (axis == 2 && face_group.normal[2] >= 0) face_group.face_key = 'south';
					if (axis == 2 && face_group.normal[2] <= 0) face_group.face_key = 'north';


				})
				face_list.push(...face_groups);
			}
		})

		if (face_list.length == 0 && box_uv_templates.length == 0) {
			progress_dialog.close();
			Blockbench.showMessage('message.no_valid_elements', 'center');
			return;
		}

		if (options.box_uv && !Project.box_uv) {
			Project.box_uv = true;
		}

		box_uv_templates.sort(function(a,b) {
			return b.template_size - a.template_size;
		})

		// MARK: Rearrange UVs into template
		let append_occupancy_snapshot = null;
		if (options.rearrange_uv) {

			let extend_x = 0;
			let extend_y = 0;
			let fill_map = {};

			// When appending to template, mark already used spots as occupied
			if (makeTexture instanceof Texture) {
				extend_x = makeTexture.width / res_multiple;
				extend_y = makeTexture.height / res_multiple;
				// 社区版开关 community_texture_generator_clear_unused（默认关闭）：关闭时不建占位快照，
				// 旧贴图里未被引用的像素原样搬进新贴图（原版行为）。
				if (options.clear_unreferenced && Settings.get('community_texture_generator_clear_unused')) {
					// Snapshot the cells still referenced by faces, so pixels left behind by
					// deleted elements can be cleared from the canvas before redrawing
					append_occupancy_snapshot = {};
				}
				let affected_elements = Outliner.elements.filter(el => el.faces);
				// 反馈#315：智能对象子页只装了智能根组的内容，贴图却是与主工程共享的同一张。
				// 只统计子页自己的面时，主工程里组外元素占用的 UV 区（在透明材质上完全看不出来）
				// 会被当成空白：新元素的 UV 直接压上去，回推主工程就是「入侵已有材质 UV」；
				// 「清除未引用的像素」还会顺手把这些面以外的像素抹掉。这里把主工程组外的占用
				// 连同 UV 空间比例一并算进占位表（子页内的同 uuid 元素已由上面统计，不重复计入）。
				const external_occupancy = (typeof SmartObject != 'undefined' && makeTexture instanceof Texture)
					? SmartObject.appendOccupancy(makeTexture)
					: null;
				function markOccupancy(element, factor) {
					for (let fkey in element.faces) {
						let face = element.faces[fkey];
						let face_texture = face.getTexture();
						// 主工程的贴图对象与子页不是同一个实例，uuid 相同即同一张贴图
						if (face_texture !== makeTexture && (!face_texture || face_texture.uuid !== makeTexture.uuid)) continue;

						let rect = face.getBoundingRect();
						if (!rect) continue;
						if (factor && (factor[0] !== 1 || factor[1] !== 1)) {
							// 面的 UV 数字属于主工程的 UV 空间，占位表属于子页的 UV 空间
							rect = {ax: rect.ax*factor[0], ay: rect.ay*factor[1], bx: rect.bx*factor[0], by: rect.by*factor[1]};
						}
						let face_matrix;
						// 多边形占位矩阵是逐 uv 格的，跨工程换算会失真，外部元素退化为整块矩形（更保守）
						if (!factor && face instanceof MeshFace) {
							face_matrix = face.getOccupationMatrix(false);
						}

						for (let x = Math.floor(rect.ax); x < Math.ceil(rect.bx); x++) {
							if (face_matrix && !face_matrix[x]) continue;
							for (let y = Math.floor(rect.ay); y < Math.ceil(rect.by); y++) {
								if (face_matrix && !face_matrix[x][y]) continue;
								if (!fill_map[x]) fill_map[x] = {};
								fill_map[x][y] = true;
								if (append_occupancy_snapshot) {
									if (!append_occupancy_snapshot[x]) append_occupancy_snapshot[x] = {};
									append_occupancy_snapshot[x][y] = true;
								}
								// #103：填充选项下已有 UV 也向右/下外扩 1 格——新模板的填充只覆盖自身右/下侧，
								// 不外扩的话新模板可以从左/上方向贴到旧 UV 上（没有 1px 间隙）
								if (options.padding) {
									if (!fill_map[x+1]) fill_map[x+1] = {};
									fill_map[x+1][y] = true;
									fill_map[x][y+1] = true;
									fill_map[x+1][y+1] = true;
								}
							}
						}

					}
				}
				affected_elements.forEach(element => markOccupancy(element, null));
				if (external_occupancy) {
					external_occupancy.elements.forEach(element => markOccupancy(element, external_occupancy.factor));
				}

				if (options.padding && !append_occupancy_snapshot) {
					// 反馈#208：填充间隙必须与「贴图里已存在的像素」也隔开一格，而不只是与面的 UV 矩形隔开。
					// 「清除未引用的像素」关闭时，UV 之外被保留的绘制内容（画笔涂出 UV、导入的图）会原样
					// 搬进新贴图，只按 UV 矩形占位的话新模板可以直接压到这些像素上，游戏里串色。
					let src_canvas = document.createElement('canvas');
					src_canvas.width = makeTexture.width;
					src_canvas.height = makeTexture.height;
					let src_ctx = src_canvas.getContext('2d', {willReadFrequently: true});
					src_ctx.imageSmoothingEnabled = false;
					src_ctx.drawImage(makeTexture.img, 0, 0);
					let cells_x = Math.ceil(src_canvas.width / res_multiple);
					let cells_y = Math.ceil(src_canvas.height / res_multiple);
					let painted_grid = new Uint8Array(cells_x * cells_y);
					try {
						let pixels = src_ctx.getImageData(0, 0, src_canvas.width, src_canvas.height).data;
						for (let py = 0; py < src_canvas.height; py++) {
							let row = Math.floor(py / res_multiple) * cells_x;
							let index = (py * src_canvas.width) * 4 + 3;
							for (let px = 0; px < src_canvas.width; px++, index += 4) {
								if (pixels[index] == 0) continue;
								painted_grid[row + Math.floor(px / res_multiple)] = 1;
							}
						}
					} catch (error) {
						// 画布不可读（未解码/跨域）时退化为只按 UV 矩形占位
					}
					for (let cx = 0; cx < cells_x; cx++) {
						for (let cy = 0; cy < cells_y; cy++) {
							if (!painted_grid[cy * cells_x + cx]) continue;
							if (!fill_map[cx]) fill_map[cx] = {};
							fill_map[cx][cy] = true;
							// 与 UV 外扩同一口径：已有内容向右/下各留一格，配合新模板自身的右/下填充环，
							// 四个方向都不会紧贴
							if (!fill_map[cx+1]) fill_map[cx+1] = {};
							fill_map[cx+1][cy] = true;
							fill_map[cx][cy+1] = true;
						}
					}
				}
			}

			
			var max_size = Math.max(extend_x, extend_y);
			if (options.power) {
				max_size = Math.getNextPower(max_size, 16);
			} else {
				max_size = Math.ceil(max_size/16)*16;
			}
			new_resolution = [max_size, max_size];

			// Check for double occupancy
			if (options.double_use) {
				function findFaceListEntry(data, face_old_pos_id) {
					let [element, face] = data;
					return face_list.find(e => {
						let element2 = (e.cube || e.mesh || e.element);
						return e.face_old_pos_id == face_old_pos_id && element == element2 && face == (e.face || e.faces[0]);
					});
				}
				for (let face_old_pos_id in double_use_faces) {
					let faces = double_use_faces[face_old_pos_id];
					if (faces.length <= 1) continue;

					let original_face_list_entry = findFaceListEntry(faces[0], face_old_pos_id);
					if (!original_face_list_entry) continue;
					original_face_list_entry.copy_to = [];
					for (let i = 1; i < faces.length; i++) {
						let entry = findFaceListEntry(faces[i], face_old_pos_id);
						if (!entry) continue;
						face_list.remove(entry);
						original_face_list_entry.copy_to.push(entry);
					}
				}
			}

			face_list.forEach(face_group => {
				if (!face_group.mesh) return;
				let face_uvs = face_group.faces.map((face, i) => {
					return face.getSortedVertices().map(vkey => {
						return face_group.vertex_uvs[face_group.keys[i]][vkey];
					})
				});
				face_group.matrix = getPolygonOccupationMatrix(face_uvs, face_group.width, face_group.height);
			})

			face_list.sort(function(a,b) {
				return b.size - a.size;
			})


			function occupy(x, y) {
				if (!fill_map[x]) fill_map[x] = {}
				fill_map[x][y] = true
			}
			function forTemplatePixel(tpl, sx, sy, cb) {
				let w = tpl.width;
				let h = tpl.height;

				if (options.padding) {
					w++; h++;
					for (let x = 0; x < w; x++) {
						if (tpl.matrix && !tpl.matrix[x] && !tpl.matrix[x-1]) continue;
						for (let y = 0; y < h; y++) {
							if (
								tpl.matrix && 
								(!tpl.matrix[x] || !tpl.matrix[x][y]) &&
								(!tpl.matrix[x-1] || !tpl.matrix[x-1][y]) &&
								(!tpl.matrix[x] || !tpl.matrix[x][y-1]) &&
								(!tpl.matrix[x-1] || !tpl.matrix[x-1][y-1])
							) continue;
							if (cb(sx+x, sy+y)) return;
						}
					}
				} else {
					for (let x = 0; x < w; x++) {
						if (tpl.matrix && !tpl.matrix[x]) continue;
						for (let y = 0; y < h; y++) {
							if (tpl.matrix && !tpl.matrix[x][y]) continue;
							if (cb(sx+x, sy+y)) return;
						}
					}
				}
			}
			function place(tpl, x, y) {
				var works = true;
				forTemplatePixel(tpl, x, y, (tx, ty) => {
					if (fill_map[tx]?.[ty]) {
						works = false;
						return true;
					}
				})
				if (works) {
					forTemplatePixel(tpl, x, y, occupy)
					tpl.posx = x;
					tpl.posy = y;
					extend_x = Math.max(extend_x, x + tpl.width);
					extend_y = Math.max(extend_y, y + tpl.height);
					return true;
				}
			}

			let total = (box_uv_templates.length * 6 + face_list.length) * 1.05;
			let handled = 0;
			// 编号65：锁定的 box UV 方块固定在原 uv_offset 位置，先占位再打包其余模板
			box_uv_templates.forEach(tpl => {
				if (!tpl.locked) return;
				tpl.posx = tpl.obj.uv_offset[0];
				tpl.posy = tpl.obj.uv_offset[1];
				for (let x = 0; x < tpl.width; x++) {
					for (let y = 0; y < tpl.height; y++) {
						occupy(Math.round(tpl.posx) + x, Math.round(tpl.posy) + y);
					}
				}
				extend_x = Math.max(extend_x, tpl.posx + tpl.width);
				extend_y = Math.max(extend_y, tpl.posy + tpl.height);
			});
			outer_loop:
			for (let tpl of box_uv_templates) {
				if (tpl.locked) continue;
				if (performance.now() - last_timeout > 24) {
					await setProgress(handled/total);
				}
				if (cancelled) return;
				handled += 6;
				//Scan for empty spot
				for (let line = 0; line < 2e3; line++) {
					for (let space = 0; space <= line; space++) {
						if (place(tpl, space, line)) continue outer_loop;
						if (space == line) continue;
						if (place(tpl, line, space)) continue outer_loop;
					}
				}
			}
			outer_loop2:
			for (let tpl of face_list) {
				if (performance.now() - last_timeout > 24) {
					await setProgress(handled/total);
				}
				if (cancelled) return;
				handled += 1;
				//Scan for empty spot
				for (var line = 0; line < 2e3; line++) {
					for (var space = 0; space <= line; space++) {
						if (place(tpl, space, line)) continue outer_loop2;
						if (space == line) continue;
						if (place(tpl, line, space)) continue outer_loop2;
					}
				}
			}

			
			var max_size = Math.max(extend_x, extend_y)
			if (options.power) {
				max_size = Math.getNextPower(max_size*res_multiple, 16)/res_multiple;
			} else {
				max_size = Math.ceil(max_size*res_multiple/16)*16/res_multiple;
			}
			new_resolution = [max_size, max_size];
		} else {
			new_resolution = makeTexture instanceof Texture
				? [makeTexture.getUVWidth(), makeTexture.getUVHeight()]
				: [Project.texture_width, Project.texture_height];
			face_list.forEach(face_group => {
				if (!face_group.mesh) return;
				let face_uvs = face_group.faces.map((face, i) => {
					let rect = face.getBoundingRect();
					face_group.posx = rect.ax;
					face_group.posy = rect.ay;
					return face.getSortedVertices().map(vkey => {
						return [face.uv[vkey][0]-rect.ax, face.uv[vkey][1]-rect.ay];
					})
				});
				face_group.matrix = getPolygonOccupationMatrix(face_uvs, face_group.width, face_group.height);
			})
		}

		await setProgress(1);

		// MARK: Create Texture
		if (background_color) {
			background_color = background_color.toRgbString()
		}
		let canvas = document.createElement('canvas');
		let ctx = canvas.getContext('2d');
		ctx.imageSmoothingEnabled = false;
		if (makeTexture instanceof Texture) {
			if (makeTexture.mode === 'link') {
				makeTexture.convertToInternal();
			}
			canvas.width = Math.max(new_resolution[0] * res_multiple, makeTexture.width);
			canvas.height = Math.max(new_resolution[1] * res_multiple, makeTexture.height);
			ctx.drawImage(makeTexture.img, 0, 0);
			if (append_occupancy_snapshot) {
				// Clear pixels of the old texture that are no longer referenced by any face,
				// so deleted elements don't leave stale pixels in the appended template
				let old_width_uv = makeTexture.width / res_multiple;
				let old_height_uv = makeTexture.height / res_multiple;
				if (background_color) ctx.fillStyle = background_color;
				for (let x = 0; x < old_width_uv; x++) {
					for (let y = 0; y < old_height_uv; y++) {
						if (append_occupancy_snapshot[x] && append_occupancy_snapshot[x][y]) continue;
						if (background_color) {
							ctx.fillRect(x * res_multiple, y * res_multiple, res_multiple, res_multiple);
						} else {
							ctx.clearRect(x * res_multiple, y * res_multiple, res_multiple, res_multiple);
						}
					}
				}
			}
		} else {
			canvas.width = new_resolution[0] * res_multiple;
			canvas.height = new_resolution[1] * res_multiple;
		}

		TextureGenerator.old_project_resolution = [Project.texture_width, Project.texture_height]

		
		// MARK: Draw Utility
		function getPolygonOccupationMatrix(vertex_uv_faces, width, height) {
			let matrix = {};
			function vSub(a, b) {
				return [a[0]-b[0], a[1]-b[1]];
			}
			function getSide(a, b) {
				let cosine_sign = a[0]*b[1] - a[1]*b[0];
				if (cosine_sign > 0) return 1;
				if (cosine_sign < 0) return -1;
			}
			function pointInsidePolygon(x, y) {
				face_uvs:
				for (let vertex_uvs of vertex_uv_faces) {
					let previous_side;
					let i = 0;
					vertices:
					for (let a of vertex_uvs) {
						let b = vertex_uvs[i+1] || vertex_uvs[0];
						let affine_segment = vSub(b, a);
						let affine_point = vSub([x, y], a);
						let side = getSide(affine_segment, affine_point);
						if (!side) continue face_uvs;
						if (!previous_side) previous_side = side;
						if (side !== previous_side) continue face_uvs;
						i++;
					}
					return true;
				}
				return false;
			}
			for (let x = 0; x < (0 + width); x++) {
				for (let y =0; y < (0 + height); y++) {
					let inside = ( pointInsidePolygon(x+0.00001, y+0.00001)
								|| pointInsidePolygon(x+0.99999, y+0.00001)
								|| pointInsidePolygon(x+0.00001, y+0.99999)
								|| pointInsidePolygon(x+0.99999, y+0.99999));
					if (!inside) {
						let px_rect = [[x+0.00001, y+0.00001], [x+0.99999, y+0.99999]]
						faces:
						for (let vertex_uvs of vertex_uv_faces) {
							let i = 0;
							for (let a of vertex_uvs) {
								let b = vertex_uvs[i+1] || vertex_uvs[0];
								if (pointInRectangle(a, ...px_rect)) {
									inside = true; break faces;
								}
								if (lineIntersectsReactangle(a, b, ...px_rect)) {
									inside = true; break faces;
								}
								i++;
							}
						}
					}
					if (inside) {
						if (!matrix[x]) matrix[x] = {};
						matrix[x][y] = true;
					}
				}
			}
			return matrix;
		}

		function drawTemplateRectangle(border_color, color, coords) {
			if (typeof background_color === 'string') {
				border_color = background_color
				color = undefined
			}
			ctx.fillStyle = border_color
			ctx.fillRect(
				Math.floor(coords.x * res_multiple),
				Math.floor(coords.y * res_multiple),
				Math.ceil(coords.w * res_multiple),
				Math.ceil(coords.h * res_multiple)
			)
			if (coords.w*res_multiple > 2 && coords.h*res_multiple > 2 && color) {
				ctx.fillStyle = color
				ctx.fillRect(
					Math.floor(coords.x * res_multiple + 1),
					Math.floor(coords.y * res_multiple + 1),
					Math.ceil(coords.w * res_multiple - 2),
					Math.ceil(coords.h * res_multiple - 2)
				)
			}
		}
		function drawTemplatePolygons(border_color, color, ftemp, pos) {
			if (!pos.w || !pos.h) return;
			if (typeof background_color === 'string') {
				border_color = background_color
				color = undefined
			}
			
			if (border_color) border_color = tinycolor(border_color).toRgb();
			if (color) color = tinycolor(color).toRgb();

			let R = res_multiple;
			let matrix = ftemp.matrix;
			Painter.scanCanvas(ctx, pos.x * R, pos.y * R, pos.w * R, pos.h * R, (x, y) => {
				x -= pos.x*R;
				y -= pos.y*R;
				if (matrix[Math.floor(x / R)] && matrix[Math.floor(x / R)][Math.floor(y / R)]) {
					if (
						color &&
						(matrix[Math.floor((x+1) / R)] && matrix[Math.floor((x+1) / R)][Math.floor(y / R)  ]) &&
						(matrix[Math.floor((x-1) / R)] && matrix[Math.floor((x-1) / R)][Math.floor(y / R)  ]) &&
						(matrix[Math.floor(x / R)  ] && matrix[Math.floor(x / R)  ][Math.floor((y+1) / R)]) &&
						(matrix[Math.floor(x / R)  ] && matrix[Math.floor(x / R)  ][Math.floor((y-1) / R)])
					) {
						return [color.r, color.g, color.b, color.a * 255];
					} else {
						return [border_color.r, border_color.g, border_color.b, border_color.a * 255];
					}
				}
			})
		}
		function drawCubeTexture(face, target) {
			let texture;
			if (!Format.single_texture) {
				if (face.texture === undefined || face.texture === null) return false;
				texture = face.getTexture()
			} else {
				texture = Texture.getDefault();
			}
			if (!texture || !texture.img) return false;
			// 编号46（竞态兜底）：源图未解码/损坏时回退模板色块，避免 0 尺寸采样画出空岛
			if (!texture.img.naturalWidth || !texture.img.naturalHeight) return false;

			ctx.save();

			let uv = face.uv.slice();

			// Determine absolute source coordinates and dimensions
			let src_x = Math.min(uv[0], uv[2]);
			let src_y = Math.min(uv[1], uv[3]);
			let src_w = Math.abs(uv[2] - uv[0]);
			let src_h = Math.abs(uv[3] - uv[1]);

			let flip_x = uv[0] > uv[2] ? -1 : 1;
			let flip_y = uv[1] > uv[3] ? -1 : 1;

			let center_x = target.x + target.w / 2;
			let center_y = target.y + target.h / 2;
			let target_w = target.w;
			let target_h = target.h;

			if (face.rotation % 180) {
				[target_h, target_w] = [target_w, target_h];
			}

			// Anchor at center of target rect
			ctx.translate(center_x * res_multiple, center_y * res_multiple);

			if (face.rotation) {
				let rad = Math.degToRad(face.rotation);
				ctx.rotate(rad);
			}

			if (flip_x !== 1 || flip_y !== 1) {
				ctx.scale(flip_x, flip_y);
			}

			ctx.imageSmoothingEnabled = false;
			// 编号46（第三轮根因）：源矩形使用精确分数 UV 域，不向外对齐源像素整数边界。
			// 向外对齐会让采样域比面实际显示的 UV 域每边最多外扩 1 源像素；当旧 UV 不是源像素对齐
			// （分数 extent 或手调 UV）时采样域≠显示域，映射被拉伸导致贴图漂移一个单位。
			let gfx = texture.img.naturalWidth / texture.getUVWidth();
			let gfp = texture.img.naturalHeight / texture.getUVHeight();
			let sx0 = Math.clamp(src_x * gfx, 0, texture.img.naturalWidth);
			let sy0 = Math.clamp(src_y * gfp, 0, texture.img.naturalHeight);
			let sx1 = Math.clamp((src_x + src_w) * gfx, 0, texture.img.naturalWidth);
			let sy1 = Math.clamp((src_y + src_h) * gfp, 0, texture.img.naturalHeight);
			ctx.drawImage(
				texture.img,
				sx0,
				sy0,
				Math.max(1, sx1 - sx0),
				Math.max(1, sy1 - sy0),
				(-target_w / 2)*res_multiple,
				(-target_h / 2)*res_multiple,
				target_w*res_multiple,
				target_h*res_multiple
			);

			ctx.restore();
			return true;
		}
		function drawMeshTexture(ftemp, coords) {
			let i = 0;
			for (let face of ftemp.faces) {

				let texture;
				if (!Format.single_texture) {
					if (face.texture === undefined) return false;
					texture = face.getTexture()
				} else {
					texture = Texture.getDefault();
				}
				if (!texture || !texture.img) return false;

				
				ctx.save()
				
				let target_uvs = ftemp.vertex_uvs[ftemp.keys[i]];
				let R = res_multiple;
				let min = [Infinity, Infinity];
				let max = [0, 0];
				let target_min = [Infinity, Infinity];
				let target_max = [0, 0];
				face.vertices.forEach(vkey => {
					min[0] = Math.min(min[0], face.uv[vkey][0]);
					min[1] = Math.min(min[1], face.uv[vkey][1]);
					max[0] = Math.max(max[0], face.uv[vkey][0]);
					max[1] = Math.max(max[1], face.uv[vkey][1]);
					target_min[0] = Math.min(target_min[0], target_uvs[vkey][0]);
					target_min[1] = Math.min(target_min[1], target_uvs[vkey][1]);
					target_max[0] = Math.max(target_max[0], target_uvs[vkey][0]);
					target_max[1] = Math.max(target_max[1], target_uvs[vkey][1]);
				})


				let a_old = face.uv[face.vertices[0]].slice();
				let b_old = face.uv[face.vertices[1]].slice();
				let a_new = target_uvs[face.vertices[0]].slice();
				let b_new = target_uvs[face.vertices[1]].slice();
				let rotation_old = Math.atan2(
					b_old[1] - a_old[1],
					b_old[0] - a_old[0],
				)
				let rotation_new = Math.atan2(
					b_new[1] - a_new[1],
					b_new[0] - a_new[0],
				)
				let rotation_difference = Math.radToDeg(rotation_new - rotation_old);
				
				ctx.beginPath()
				// Mask
				for (let x in ftemp.matrix) {
					x = parseInt(x);
					for (let y in ftemp.matrix[x]) {
						y = parseInt(y);
						ctx.rect((coords.x + x)*R, (coords.y + y)*R, R, R);
					}
				}
				ctx.closePath();
				ctx.clip();
				ctx.imageSmoothingEnabled = false;

				let source_dimensions = [
					min[0] / texture.getUVWidth() * texture.img.naturalWidth,
					min[1] / texture.getUVHeight() * texture.img.naturalHeight,
					Math.ceil((max[0] - min[0]) / texture.getUVWidth() * texture.img.naturalWidth),
					Math.ceil((max[1] - min[1]) / texture.getUVHeight() * texture.img.naturalHeight),
				];
				let target_pos = [
					coords.x*R + target_min[0] * R,
					coords.y*R + target_min[1] * R,
				];
				let target_size = [
					Math.ceil((target_max[0] - target_min[0]) * R),
					Math.ceil((target_max[1] - target_min[1]) * R),
				];

				let rotate = Math.round((((rotation_difference + 540) % 360) - 180) / 90) * 90;
				if (rotate) {
					let offset = [
						coords.x*R + (target_min[0] + (target_max[0] - target_min[0])/2) * R,
						coords.y*R + (target_min[1] + (target_max[1] - target_min[1])/2) * R,
					]
					ctx.translate(...offset);
					ctx.rotate(Math.degToRad(Math.round(rotation_difference / 90) * 90));
					ctx.translate(-offset[0], -offset[1]);
					
					if (Math.abs(rotate) == 90) {
						target_size = target_size.reverse();
						target_pos[0] = target_pos[0] - target_size[0]/2 + target_size[1]/2;
						target_pos[1] = target_pos[1] - target_size[1]/2 + target_size[0]/2;
					}
				}
				target_pos = target_pos.map(value => Math.round(value));
				ctx.drawImage(
					texture.img,
					...source_dimensions,
					...target_pos,
					...target_size
				)
				ctx.restore()
				i++;
			}
			return true;
		}

		// MARK: Place UVs and fill texture
		face_list.forEach(function(ftemp) {
			var pos = {
				x: ftemp.posx,
				y: ftemp.posy,
				w: Math.ceil(ftemp.width * res_multiple) / res_multiple,
				h: Math.ceil(ftemp.height * res_multiple) / res_multiple
			}
			var d = TextureGenerator.face_data[ftemp.face_key] ?? TextureGenerator.face_data.south;
			
			if (ftemp.cube) {
				// Cube
				if (!ftemp.texture ||
					!drawCubeTexture(ftemp.face, pos)
				) {
					drawTemplateRectangle(d.c1, d.c2, pos)
				}
			} else if (ftemp.mesh) {
				// Mesh
				if (!ftemp.texture ||
					!drawMeshTexture(ftemp, pos)
				) {
					drawTemplatePolygons(d.c1, d.c2, ftemp, pos)
				}
			}

			if (options.rearrange_uv) {
				function applyUV(source, target) {
					if (target.cube) {
						// 保持原分数 extent 与亚像素对齐（编号46）：UV 矩形内嵌于岛，
						// 右/下偏移 align + 原 extent，避免边缘像素列丢失导致的贴图漂移
						let ax = target.align_x ?? 0;
						let ay = target.align_y ?? 0;
						let ew = target.extent_w ?? pos.w;
						let eh = target.extent_h ?? pos.h;
						target.face.extend({
							rotation: 0,
							uv: [pos.x + ax, pos.y + ay, pos.x + ax + ew, pos.y + ay + eh],
						})
						if (source != target) {
							// Double occupancy mirroring
							let relative_flip_x = target.mirror_x * source.mirror_x;
							let relative_flip_y = target.mirror_y * source.mirror_y;
							if (target.rotation % 180) {
								[relative_flip_x, relative_flip_y] = [relative_flip_y, relative_flip_x];
							}
							let relative_rotation = (360 - source.rotation + target.rotation) % 360;
							if (source.face.cube.name == 'Tail') console.log({target, source}, relative_rotation, source.rotation, target.rotation)
							target.face.rotation = relative_rotation;
							if (relative_flip_x == -1) {
								[target.face.uv[2], target.face.uv[0]] = [target.face.uv[0], target.face.uv[2]];
							}
							if (relative_flip_y == -1) {
								[target.face.uv[3], target.face.uv[1]] = [target.face.uv[1], target.face.uv[3]];
							}
						}
					} else {
						target.faces.forEach((face, i) => {
							let source_face = source.faces[i];
							let source_fkey = source.keys[i];
							if (!source_face || !source_fkey) return;
							face.vertices.forEach((vkey, j) => {
								let source_vkey = vkey;
								if (ftemp.copy_to?.length) {
									for (let vkey2 of source_face.vertices) {
										let vertex_uv_a = source_face.uv[vkey2];
										let vertex_uv_b = face.uv[vkey];
										if (Math.epsilon(vertex_uv_a[0], vertex_uv_b[0], 0.002) && Math.epsilon(vertex_uv_a[1], vertex_uv_b[1], 0.002)) {
											source_vkey = vkey2;
											break;
										}
									}
								}
								if (!face.uv[vkey]) face.uv[vkey] = [];
								if (source.vertex_uvs[source_fkey][source_vkey]) {
									face.uv[vkey][0] = source.vertex_uvs[source_fkey][source_vkey][0] + source.posx;
									face.uv[vkey][1] = source.vertex_uvs[source_fkey][source_vkey][1] + source.posy;
								}
							})
						})
					}
				}
				if (ftemp.copy_to) {
					for (let ftemp2 of ftemp.copy_to) {
						applyUV(ftemp, ftemp2);
					}
				}
				applyUV(ftemp, ftemp);
			}
		})
		box_uv_templates.forEach((t) => {
			if (options.rearrange_uv) {
				t.obj.uv_offset[0] = t.posx;
				t.obj.uv_offset[1] = t.posy;
				if (Project.box_uv || Format.optional_box_uv) t.obj.box_uv = true;
				//if true, dupes must be flipped
				let reverse_flip = t.obj.mirror_uv;
				t.obj.mirror_uv = false;

				if (t.duplicates) {
					t.duplicates.forEach(dupl => {
						if (dupl.obj !== t.obj) {
							dupl.obj.mirror_uv = dupl.obj.mirror_uv !== reverse_flip;
						}
					})
				}
			}
			TextureGenerator.paintCubeBoxTemplate(t.obj, options.texture, canvas, t, false, res_multiple);
		})

		var dataUrl = canvas.toDataURL()
		let texture = typeof makeTexture == 'function' ? makeTexture(dataUrl) : makeTexture;
		if (makeTexture instanceof Texture) {
			makeTexture.updateSource(dataUrl);
		}

		let affected_elements = TextureGenerator.changeUVResolution(new_resolution[0], new_resolution[1], texture, element_list);

		if (texture) {
			element_list.forEach(function(element) {
				if (!Format.single_texture) {
					for (var key in element.faces) {
						if (element.faces[key].texture !== null) {
							element.faces[key].texture = texture.uuid;
						}
					}
					element.preview_controller.updateFaces(element);
				}
				element.preview_controller.updateUV(element);
				if (typeof element.autouv !== 'undefined') {
					element.autouv = 0;
				}
			})
		}
		if (options.rearrange_uv) {
			box_uv_templates.forEach(function(t) {
				t.obj.uv_offset[0] = t.posx;
				t.obj.uv_offset[1] = t.posy;

				if (t.duplicates) {
					t.duplicates.forEach(dupl => {
						if (dupl.obj !== t.obj) {
							dupl.obj.uv_offset[0] = t.posx;
							dupl.obj.uv_offset[1] = t.posy;
						}
					})
				}
			})
		}


		updateSelection();
		Blockbench.dispatchEvent('generate_texture_template', {
			options,
			elements: element_list,
			texture,
			resolution_multiplier: res_multiple,
			data: {face_list, box_uv_templates}
		})
		setTimeout(Canvas.updatePixelGrid, 1);
		Undo.finishEdit(makeTexture instanceof Texture ? 'Append to template' : 'Create template', {
			textures: [texture],
			bitmap: true,
			elements: [...element_list, ...affected_elements],
			selected_texture: true,
			uv_only: true,
			uv_mode: true
		})
		progress_dialog.close();
		setProgress();
		// Warning
		if (element_list.find(element => {
			if (!element.getTypeBehavior('cube_faces') || !element.box_uv) return false;
			let size = element.size();
			return (size[0] > 0.001 && size[0] < 0.999) || (size[1] > 0.001 && size[1] < 0.999) || (size[2] > 0.001 && size[2] < 0.999)
		})) {
			Blockbench.showMessageBox({
				title: 'message.small_face_dimensions.title',
				message: tl('message.small_face_dimensions.message') + (Format.optional_box_uv ? '\n\n' + tl('message.small_face_dimensions.face_uv') : ''),
				icon: 'warning',
			})
		}
	},
	generateColorMapTemplate(options, cb) {

		var background_color = options.color;
		var texture = options.texture;
		var new_resolution = [];

		var face_list = [];
		var element_list = (Format.single_texture ? Outliner.elements : Outliner.selected).filter(el => {
			return (el.getTypeBehavior('cube_faces') || el instanceof Mesh) && el.visibility;
		});

		Undo.initEdit({
			textures: [],
			elements: element_list,
			uv_only: true,
			selected_texture: true,
			uv_mode: true
		})

		element_list.forEach(element => {
			let mirror_modeling_duplicate = BarItems.mirror_modeling.value && MirrorModeling.cached_elements[element.uuid] && MirrorModeling.cached_elements[element.uuid].is_copy;
			if (mirror_modeling_duplicate) return;
			for (let fkey in element.faces) {
				let face = element.faces[fkey];
				if (element instanceof Mesh && face.vertices.length <= 2) continue;
				if (element.getTypeBehavior('cube_faces') && face.texture === null) continue;
				face_list.push({element, fkey, face});
			}
		})

		if (face_list.length == 0) {
			Blockbench.showMessage('message.no_valid_elements', 'center')
			return;
		}

		var max_size = Math.ceil(Math.sqrt(face_list.length));
		if (options.power) {
			max_size = Math.getNextPower(max_size, 16);
		} else {
			max_size = Math.ceil(max_size/16)*16;
		}
		new_resolution = [max_size, max_size];

		if (background_color && background_color.getAlpha() != 0) {
			background_color = background_color.toRgbString()
		}
		var canvas = document.createElement('canvas')
		canvas.width = new_resolution[0];
		canvas.height = new_resolution[1];
		var ctx = canvas.getContext('2d');
		ctx.fillStyle = typeof background_color == 'string' ? background_color : 'white';
		ctx.imageSmoothingEnabled = false;
		let texture_ctxs = {};

		//Drawing
		face_list.forEach(({face}, i) => {
			let x = i % max_size;
			let y = Math.floor(i / max_size);

			let texture;
			if (!Format.single_texture) {
				if (face.texture !== undefined && face.texture !== null) {
					texture = face.getTexture()
				}
			} else {
				texture = Texture.getDefault();
			}
			if (texture && texture.img) {
				if (!texture_ctxs[texture.uuid]) {
					texture_ctxs[texture.uuid] = new CanvasFrame(texture.img).ctx;
				}
				let color = Painter.getPixelColor(
					texture_ctxs[texture.uuid],
					Math.floor((face instanceof CubeFace ? face.uv : face.uv[face.vertices[0]])[0] / texture.getUVWidth() * texture.width),
					Math.floor((face instanceof CubeFace ? face.uv : face.uv[face.vertices[0]])[1] / texture.getUVHeight() * texture.height),
				);
				ctx.fillStyle = color ? color.toHexString() : 'white';
			} else {
				ctx.fillStyle = typeof background_color == 'string' ? background_color : 'white';
			}

			ctx.fillRect(x, y, 1, 1);

			if (face instanceof CubeFace) {
				face.uv = [x+0.25, y+0.25, x+0.75, y+0.75];
			} else if (face instanceof MeshFace) {
				let vertices = face.getSortedVertices();
				face.uv[vertices[0]] = [x+0.75, y+0.25];
				face.uv[vertices[1]] = [x+0.25, y+0.25];
				face.uv[vertices[2]] = [x+0.25, y+0.75];
				if (vertices[3]) face.uv[vertices[3]] = [x+0.75, y+0.75];
			}
		})
		var dataUrl = canvas.toDataURL()
		var texture = cb(dataUrl)

		let affected_elements = TextureGenerator.changeUVResolution(new_resolution[0], new_resolution[1], texture, element_list);

		if (texture) {
			face_list.forEach(({face, fkey}, i) => {
				face.texture = texture.uuid;
			})
			element_list.forEach(function(element) {
				element.preview_controller.updateFaces(element);
				element.preview_controller.updateUV(element);
				if (typeof element.autouv !== 'undefined') {
					element.autouv = 0;
				}
			})
		}
		updateSelection()
		setTimeout(Canvas.updatePixelGrid, 1);
		Undo.finishEdit('Create template', {
			textures: [texture],
			bitmap: true,
			elements: [...element_list, ...affected_elements],
			selected_texture: true,
			uv_only: true,
			uv_mode: true
		})
	},
	//Misc
	//「按贴图尺寸调整 UV」（创建贴图对话框可选项）：按新旧分辨率比例等比缩放所有元素的 UV。
	//old_size 为创建前的 UV 尺寸 [width, height]；箱型 UV 缩放 uv_offset，逐面 UV 缩放 face.uv
	adjustUVToTexture(new_width, new_height, old_size) {
		let factor_x = new_width / old_size[0];
		let factor_y = new_height / old_size[1];
		let changed_elements = [];
		if (factor_x === 1 && factor_y === 1) return changed_elements;

		Outliner.elements.forEach(element => {
			if (!element.faces) return;
			if (element.box_uv && element.uv_offset) {
				element.uv_offset[0] *= factor_x;
				element.uv_offset[1] *= factor_y;
			} else if (element.getTypeBehavior('cube_faces')) {
				for (var key in element.faces) {
					let uv = element.faces[key].uv;
					uv[0] *= factor_x;
					uv[2] *= factor_x;
					uv[1] *= factor_y;
					uv[3] *= factor_y;
				}
			} else if (element instanceof Mesh) {
				for (var fkey in element.faces) {
					let uv = element.faces[fkey].uv;
					for (let vkey in uv) {
						uv[vkey][0] *= factor_x;
						uv[vkey][1] *= factor_y;
					}
				}
			} else {
				return;
			}
			element.preview_controller.updateUV(element);
			changed_elements.push(element);
		})
		return changed_elements;
	},
	changeUVResolution(width, height, texture, element_list) {
		let factor_x = width / Project.getUVWidth(texture);
		let factor_y = height / Project.getUVHeight(texture);

		Project.texture_width = width;
		Project.texture_height = height;

		if (texture) {
			texture.uv_width = width;
			texture.uv_height = height;
			texture.flags.delete('update_uv_size_from_resolution');
		}
		let changed_elements = [];

		if (!Project.box_uv && !Format.single_texture && !Format.per_texture_uv_size && (factor_x !== 1 || factor_y !== 1)) {
			// 编号46（生命周期）：排除集必须用扫描时捕获的 element_list，而非 finale 时的实时
			// el.selected——generateTemplate 跨 await，中途选择变化会导致面 UV 既不重写也不缩放
			let excluded = element_list || Outliner.selected;
			changed_elements = Outliner.elements.filter(el => el.faces && !excluded.includes(el));
			Undo.current_save.addElements(changed_elements, {uv_only: true});

			changed_elements.forEach(element => {
				if (element.getTypeBehavior('cube_faces')) {
					for (var key in element.faces) {
						let face = element.faces[key];
						if (texture && face.getTexture() == texture) continue;
						if (face.texture) {
							face.uv[0] *= factor_x
							face.uv[1] *= factor_y;
							face.uv[2] *= factor_x;
							face.uv[3] *= factor_y;
						}
					}
				} else if (element instanceof Mesh) {
					for (var fkey in element.faces) {
						let face = element.faces[fkey];
						if (texture && face.getTexture() == texture) continue;
						for (let vkey in face.uv) {
							face.uv[vkey][0] *= factor_x;
							face.uv[vkey][1] *= factor_y;
						}
					}
				}
				element.preview_controller.updateUV(element);
			})
		}
		return changed_elements;
	}
}

Object.assign(window, {
	TextureGenerator
});
