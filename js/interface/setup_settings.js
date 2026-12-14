import { AutoBackup } from "../auto_backup";
import { changeImageEditor } from "../desktop";
import { currentwindow } from "../native_apis";
import { Setting, Settings, SettingsProfile } from "./settings";
import { addStartScreenSection } from "./start_screen";

function setupSettings() {
	if (localStorage.getItem('settings') != null) {
		Settings.stored = JSON.parse(localStorage.getItem('settings'));
	}
	
	//General
	new Setting('language', {value: 'en', type: 'select', requires_restart: true, options: Language.options});
	new Setting('username', {value: '', type: 'text'});
	new Setting('streamer_mode', {value: false, onChange() {
		StartScreen.vue._data.redact_names = settings.streamer_mode.value;
		Interface.status_bar.vue.$data.streamer_mode = settings.streamer_mode.value;
		updateStreamerModeNotification();
	}});
	new Setting('classroom_mode', {value: false, requires_restart: true});
	new Setting('cdn_mirror', {value: false});
	new Setting('recovery_save_interval', {value: 30, type: 'number', min: 0, onChange() {
		clearTimeout(AutoBackup.loop_timeout);
		AutoBackup.backupProjectLoop(false);
	}});

	//Interface
	new Setting('interface_mode', 		{category: 'interface', value: 'auto', requires_restart: true, type: 'select', options: {
		'auto': tl('settings.interface_mode.auto'),
		'desktop': tl('settings.interface_mode.desktop'),
		'mobile': tl('settings.interface_mode.mobile'),
	}});
	new Setting('interface_scale', 		{category: 'interface', value: 100, min: 40, max: 200, type: 'number', condition: isApp, onChange() {
		var factor = Math.clamp(settings.interface_scale.value, 40, 200) / 100;
		currentwindow.webContents.setZoomFactor(factor)
		resizeWindow()
	}});
	new Setting('hide_tab_bar', 		{category: 'interface', value: Blockbench.isMobile, onChange() {
		updateTabBarVisibility();
	}});
	new Setting('mobile_panel_side',	{category: 'interface', value: 'right', condition: Blockbench.isMobile, type: 'select', options: {
		'right': tl('generic.right'),
		'left': tl('generic.left'),
	}, onChange() {
		document.body.classList.toggle('mobile_sidebar_left', settings.mobile_panel_side.value == 'left');
	}});
	new Setting('status_bar_modifier_keys', {category: 'interface', value: true, condition: !Blockbench.isTouch, onChange(value) {
		Interface.status_bar.vue.show_modifier_keys = value;
	}});
	new Setting('status_bar_transform_sliders', {category: 'interface', value: true, condition: Blockbench.isTouch, onChange(value) {
		updateInterface();
	}});
	new Setting('always_show_splash_art',{category: 'interface', value: true});
	new Setting('origin_size',  		{category: 'interface', value: 10, type: 'number', min: 2, max: 40});
	new Setting('control_size',  		{category: 'interface', value: 10, type: 'number', min: 2, max: 40});
	new Setting('motion_trails',  		{category: 'interface', value: true, onChange() {
		if (Animator.open) {
			Canvas.scene[this.value ? 'add' : 'remove'](Animator.motion_trail);
			Animator.showMotionTrail(null, true);
			Animator.preview();
		}
	}});
	new Setting('seethrough_outline', 	{category: 'interface', value: false, onChange(value) {
		Canvas.outlineMaterial.depthTest = !value;
		Canvas.meshOutlineMaterial.depthTest = !value;
	}});
	new Setting('outliner_colors', 		{category: 'interface', value: true});
	new Setting('preview_checkerboard',	{category: 'interface', value: true, onChange() {
		$('#center').toggleClass('checkerboard', settings.preview_checkerboard.value);
	}});
	new Setting('uv_checkerboard', 		{category: 'interface', value: true, onChange(val) {
		UVEditor.vue.checkerboard = val;
	}});
	new Setting('display_uv', 			{category: 'interface', value: 'selected_elements', type: 'select', options: {
		selected_faces: 'settings.display_uv.selected_faces',
		selected_elements: 'settings.display_uv.selected_elements',
		all_elements: 'settings.display_uv.all_elements',
	}, onChange(value) {
		BarItems.edit_mode_uv_overlay.value = value == 'all_elements';
		BarItems.edit_mode_uv_overlay.updateEnabledState();
	}});
	new Setting('timecode_frame_number',{category: 'interface', value: false, onChange() {
		Timeline.vue.updateTimecodes();
	}});
	new Setting('only_selected_bezier_handles',{category: 'interface', value: false, onChange(val) {
		Timeline.vue.show_all_handles = !val;
	}});
	new Setting('autocomplete_code',	{category: 'interface', value: true});
	
	//Preview 
	new Setting('brightness',  		{category: 'preview', value: 50, type: 'number', min: 0, max: 400, onChange() {
		Canvas.updateShading();
	}});
	new Setting('shading', 	  		{category: 'preview', value: true, onChange() {
		Canvas.updateShading()
	}});
	new Setting('antialiasing', 	{category: 'preview', value: true, requires_restart: true});
	new Setting('antialiasing_bleed_fix', 	{category: 'preview', value: true, requires_restart: true});
	new Setting('fov', 		  		{category: 'preview', value: 45, type: 'number', min: 1, max: 120, onChange(val) {
		Preview.all.forEach(preview => preview.setFOV(val));
	}});
	new Setting('camera_near_plane',{category: 'preview', value: 1, type: 'number', min: 0.01, max: 100, onChange(val) {
		Preview.all.forEach(preview => {
			preview.camPers.near = val;
			preview.camPers.updateProjectionMatrix();
		});
	}});
	new Setting('maximum_zoom_distance',{category: 'preview', value: 4000, type: 'number', min: 16, onChange(val) {
		Preview.all.forEach(preview => preview.controls.maxDistance = val);
	}});
	new Setting('render_sides', 			{category: 'preview', value: 'auto', type: 'select', options: {
		'auto': tl('settings.render_sides.auto'),
		'front': tl('settings.render_sides.front'),
		'double': tl('settings.render_sides.double'),
	}, onChange() {
		Canvas.updateRenderSides();
	}});
	// #117：负尺寸块（from>to）始终按「外面」渲染，普通块仍跟随渲染面设置
	new Setting('negative_size_front_faces', {category: 'preview', value: false, onChange() {
		if (typeof Canvas !== 'undefined') Canvas.updateAllFaces();
	}});
	new Setting('constant_outlines', 		{category: 'preview', value: false, onChange() { updateSelection() }});
	// 反馈#285：仅隐藏定位器在空间预览中的船锚图标（不影响定位器可见性与导出），同时在视图菜单/快捷键设置中暴露
	new Setting('show_locator_markers', 	{category: 'preview', value: true, onChange() { updateSelection() }});
	new Setting('tone_mapping', 			{category: 'preview', value: 'none', type: 'select', options: {
		none: tl('generic.none'),
		linear: 'Linear',
		reinhard: 'Reinhard',
		cineon: 'Cineon',
		aces_filmic: 'ACES Filmic',
		// agx: 'AgX',
		// neutral: 'Neutral',
	}, onChange() {
		for (let preview of Preview.all) {
			preview.updateToneMapping();
		}
		Canvas.updateShading();
		for (let model of PreviewModel.getActiveModels()) {
			model.material.needsUpdate = true;
		}
	}});
	new Setting('fps_limit',						{category: 'preview', value: 144, min: 10, max: 1024, type: 'number'});
	new Setting('background_rendering', 			{category: 'preview', value: true});
	new Setting('flipbook_textures_in_animation',	{category: 'preview', value: true});
	new Setting('particle_tick_rate',				{category: 'preview', value: 30, type: 'number', min: 1, max: 1000, onChange() {
		WinterskyScene.global_options.tick_rate = this.value;
	}});
	new Setting('volume', 							{category: 'preview', value: 80, min: 0, max: 200, type: 'number'});
	new Setting('audio_scrubbing',					{category: 'preview', value: true});
	new Setting('save_view_per_tab',				{category: 'preview', value: true});
	new Setting('display_skin',						{category: 'preview', value: false, type: 'click', icon: 'icon-player', click: function() { changeDisplaySkin() }});

	new Setting('viewport_rotate_speed',	{category: 'controls', value: 100, min: 10, max: 1000, type: 'number', onChange(value) {
		Preview.all.forEach(viewport => viewport.controls.rotateSpeed = value / 100)
	}});
	new Setting('viewport_zoom_speed',		{category: 'controls', value: 100, min: 10, max: 1000, type: 'number', onChange(value) {
		Preview.all.forEach(viewport => viewport.controls.zoomSpeed = value / 100 * 1.5)
	}});
	new Setting('editor_2d_zoom_speed',		{category: 'controls', value: 100, min: 10, max: 1000, type: 'number'});
	new Setting('gamepad_controls',			{category: 'controls', value: false});
	new Setting('double_click_switch_tools',{category: 'controls', value: true});
	new Setting('canvas_unselect',  		{category: 'controls', value: false});
	new Setting('double_click_select_reference',{category: 'controls', value: true});
	new Setting('selection_tolerance', 		{category: 'controls', value: 10, type: 'number', min: 1, max: 50});

	//Edit
	new Setting('undo_selections',			{category: 'edit', value: false});
	new Setting('undo_limit',				{category: 'edit', value: 256, type: 'number', min: 1});
	new Setting('highlight_cubes',  		{category: 'edit', value: true, onChange() {
		Canvas.updateCubeHighlights();
	}});
	new Setting('outliner_reveal_on_select', {category: 'edit', value: true})
	new Setting('allow_display_slot_mirror', {category: 'edit', value: false, onChange(value) {
		DisplayMode.vue.allow_mirroring = value;
	}})
	new Setting('local_position_values',	{category: 'edit', value: false});
	new Setting('transform_cube_from_center',{category: 'edit', value: false});
	new Setting('deactivate_size_limit',	{category: 'edit', value: false});
	new Setting('modded_entity_integer_size',{category:'edit', value: true});
	new Setting('vertex_merge_distance',	{category: 'edit', value: 0.1, step: 0.01, type: 'number', min: 0});
	new Setting('preview_paste_behavior',	{category: 'edit', value: 'always_ask', type: 'select', options: {
		'always_ask': tl('settings.preview_paste_behavior.always_ask'),
		'outliner': tl('menu.paste.outliner'),
		'face': tl('menu.paste.face'),
		'mesh_selection': tl('menu.paste.mesh_selection'),
	}});
	new Setting('stretch_linked',			{category: 'edit', value: true});
	new Setting('auto_keyframe',			{category: 'edit', value: true});
	// 社区版：复制骨骼动画时同步 molang 变量数字后缀（#136）——新旧骨骼名尾部数字不同则
	// 把复制出的关键帧里 v.xxxNN / temp.xxxNN 的两位数字后缀同步改为新骨骼的数字。默认关。
	new Setting('community_duplicate_bone_var_suffix', {category: 'edit', value: false});
	new Setting('detect_flipbook_textures',	{category: 'edit', value: true});

	//Paint
	new Setting('color_picker_style',			{category: 'paint', value: 'box', type: 'select',
		options: {
			box: 'menu.color_picker.picker_type.square',
			wheel: 'menu.color_picker.picker_type.wheel_static',
			wheel_rotate: 'menu.color_picker.picker_type.wheel',
			normal: 'menu.color_picker.picker_type.normal',
		},
		onChange(value) {
			Interface.Panels.color.vue.picker_type = value;
		}
	});
	new Setting('brush_cursor_2d',					{category: 'paint', value: true});
	new Setting('brush_cursor_3d',					{category: 'paint', value: true, onChange(value) {
		if (!value) scene.remove(Canvas.brush_outline);
	}});
	new Setting('outlines_in_paint_mode',			{category: 'paint', value: true});
	new Setting('move_with_selection_tool',			{category: 'paint', value: true});
	new Setting('pick_color_opacity',				{category: 'paint', value: false});
	new Setting('pick_combined_color',				{category: 'paint', value: false});
	new Setting('color_picker_tool_switch',			{category: 'paint', value: true});
	new Setting('paint_through_transparency',		{category: 'paint', value: true});
	new Setting('paint_side_restrict',				{category: 'paint', value: true});
	new Setting('opacity_range',					{category: 'paint', value: '255', type: 'select', options: {
		'255': '0-255',
		'100': '0-100%',
	}, onChange(value) {
		BarItems.slider_brush_opacity.update();
		BarItems.layer_opacity.update();
	}});
	new Setting('limit_brush_opacity_per_stroke',	{category: 'paint', value: true});
	new Setting('paint_with_stylus_only',			{category: 'paint', value: false});
	new Setting('brush_opacity_modifier',			{category: 'paint', value: 'none', type: 'select', options: {
		'pressure': tl('settings.brush_modifier.pressure'),
		'tilt': tl('settings.brush_modifier.tilt'),
		'none': tl('settings.brush_modifier.none'),
	}});
	new Setting('brush_size_modifier', {category: 'paint', value: 'none', type: 'select', options: {
		'pressure': tl('settings.brush_modifier.pressure'),
		'tilt': tl('settings.brush_modifier.tilt'),
		'none': tl('settings.brush_modifier.none'),
	}});
	new Setting('image_editor',  	{category: 'paint', value: false, type: 'click',
		launch_setting: true,
		condition: isApp,
		icon: 'fas.fa-pen-square',
		click: function() {changeImageEditor(null) }
	});
	
	//Grid
	new Setting('grids',				{category: 'grid', value: true, onChange() {Canvas.buildGrid()}});
	new Setting('base_grid',			{category: 'grid', value: true, onChange() {Canvas.buildGrid()}});
	new Setting('large_grid', 			{category: 'grid', value: true, onChange() {Canvas.buildGrid()}});
	new Setting('full_grid',			{category: 'grid', value: false, onChange() {Canvas.buildGrid()}});
	new Setting('large_box',			{category: 'grid', value: false, onChange() {Canvas.buildGrid()}});
	new Setting('large_grid_size',		{category: 'grid', value: 3, type: 'number', min: 0, max: 2000, onChange() {Canvas.buildGrid()}});
	//new Setting('display_grid',		{category: 'grid', value: false});
	new Setting('pixel_grid',			{category: 'grid', value: false, onChange(value) {
		Canvas.updatePixelGrid();
		UVEditor.vue.pixel_grid = value;
	}});
	new Setting('painting_grid',		{category: 'grid', value: true, onChange(value) {
		Canvas.updatePixelGrid();
		UVEditor.vue.pixel_grid = value;
	}});
	new Setting('image_editor_grid_size',{category: 'grid', type: 'number', value: 16, onChange() {
		UVEditor.vue.zoom += 0.01;
		UVEditor.vue.zoom -= 0.01;
	}});
	new Setting('ground_plane',			{category: 'grid', value: false, onChange() {
		Canvas.ground_plane.visible = this.value;
	}});
	new Setting('ground_plane_size',	{category: 'grid', type: 'number', value: 256, min: 1, max: 8192, onChange() {
		Canvas.buildGroundPlane?.();
	}});
	new Setting('ground_plane_double_side',{category: 'grid', value: false, onChange() {
		Canvas.groundPlaneMaterial.side = this.value ? THREE.DoubleSide : THREE.FrontSide;
	}});
	
	//Snapping
	new Setting('edit_size',		{category: 'snapping', value: 16, type: 'number', min: 1, max: 8192, onChange() {Canvas.buildGrid()}});
	new Setting('shift_size', 		{category: 'snapping', value: 64, type: 'number', min: 1, max: 8192});
	new Setting('ctrl_size',		{category: 'snapping', value: 160, type: 'number', min: 1, max: 8192});
	new Setting('ctrl_shift_size',	{category: 'snapping', value: 640, type: 'number', min: 1, max: 8192});
	new Setting('negative_size',	{category: 'snapping', value: false});
	new Setting('nearest_rectangle_select',{category: 'snapping', value: false});
	
	//Defaults
	new Setting('default_cube_size',				{category: 'defaults', value: 2, type: 'number', min: 0, max: 32});
	new Setting('autouv',							{category: 'defaults', value: true});
	new Setting('inherit_parent_color',				{category: 'defaults', value: false});
	new Setting('create_rename', 					{category: 'defaults', value: false});
	new Setting('default_path', 					{category: 'defaults', value: false, type: 'click', condition: isApp, icon: 'burst_mode', click: function() { openDefaultTexturePath() }});
	new Setting('default_bedrock_format',			{category: 'defaults', type: 'select', value: 'entity', options: {
		entity: 'format.bedrock',
		block: 'format.bedrock_block',
	}});
	new Setting('default_java_block_version',		{category: 'defaults', type: 'select', value: 'latest', options: {
		latest: 'Latest',
		'1.21.11': '1.21.11 - 26.2',
		'1.21.6': '1.21.6 - 1.21.10',
		'1.9.0': '1.9 - 1.21.5',
	}});
	new Setting('animation_snap',					{category: 'defaults', value: 24, type: 'number'});
	new Setting('default_keyframe_interpolation',	{category: 'defaults', value: 'linear', type: 'select', options: {
		linear: 'action.keyframe_interpolation.linear',
		catmullrom: 'action.keyframe_interpolation.catmullrom',
		bezier: 'action.keyframe_interpolation.bezier',
		step: 'action.keyframe_interpolation.step',
	}});
	new Setting('uniform_keyframe',					{category: 'defaults', value: true});
	// #88：导入动画时是否自动为 molang 变量生成占位符控件（默认关，避免中间变量刷屏；手动编写的行不受影响）
	new Setting('animation_auto_variable_placeholders', {category: 'community', value: false});
	
	//Dialogs
	new Setting('new_project_dialog',		{category: 'dialogs', value: true});
	new Setting('dialog_larger_cubes', 		{category: 'dialogs', value: true, name: tl('message.model_clipping.title'), description: tl('settings.dialog.desc', [tl('message.model_clipping.title')])});
	new Setting('dialog_rotation_limit', 	{category: 'dialogs', value: true, name: tl('message.rotation_limit.title'), description: tl('settings.dialog.desc', [tl('message.rotation_limit.title')])});
	new Setting('dialog_loose_texture', 	{category: 'dialogs', value: true, name: tl('message.loose_texture.title'), description: tl('settings.dialog.desc', [tl('message.loose_texture.title')])});
	new Setting('dialog_invalid_characters',{category: 'dialogs', value: true, name: tl('message.invalid_characters.title'), description: tl('settings.dialog.desc', [tl('message.invalid_characters.title')])});
	new Setting('dialog_generated_item_model', {category: 'dialogs', value: true, name: tl('message.generated_item_model.title'), description: tl('settings.dialog.desc', [tl('message.generated_item_model.title')])});
	new Setting('dialog_save_codec',		{category: 'dialogs', value: true, name: tl('message.save_codec_selector.title'), description: tl('settings.dialog.desc', [tl('message.save_codec_selector.title')])});
	
	//Application
	new Setting('recent_projects', {category: 'application', value: 32, max: 256, min: 0, type: 'number', condition: isApp});
	new Setting('backup_interval', {category: 'application', value: 10, type: 'number', min: 0, condition: isApp});
	new Setting('backup_retain', {category: 'application', value: 30, type: 'number', min: 0, condition: isApp});
	new Setting('automatic_plugin_updates', {category: 'application', value: true, condition: isApp});
	new Setting('hardware_acceleration', {category: 'application', value: true, requires_restart: true, condition: isApp, launch_setting: true});
	new Setting('native_window_frame', {category: 'application', value: false, requires_restart: true, condition: isApp, launch_setting: true});
	
	//Export
	new Setting('json_indentation',		{category: 'export', value: 'tabs', type: 'select', options: {
		tabs: tl('settings.json_indentation.tabs'),
		spaces_4: tl('settings.json_indentation.spaces_4'),
		spaces_2: tl('settings.json_indentation.spaces_2'),
	}});
	new Setting('final_newline',		{category: 'export', value: false});
	new Setting('minifiedout',			{category: 'export', value: false});
	new Setting('export_asset_paths',	{category: 'export', condition: isApp, value: 'relative', type: 'select', options: {
		relative: tl('settings.export_asset_paths.relative'),
		absolute: tl('settings.export_asset_paths.absolute'),
		both: tl('settings.export_asset_paths.both'),
		none: tl('settings.export_asset_paths.none'),
	}});
	new Setting('embed_textures', 		{category: 'export', value: true});
	new Setting('minify_bbmodel', 		{category: 'export', value: true});
	new Setting('export_empty_groups',	{category: 'export', value: true});
	new Setting('export_groups', 		{category: 'export', value: true});
	new Setting('java_export_pivots', 	{category: 'export', value: true});
	new Setting('optifine_save_default_texture',{category: 'export', value: true});
	new Setting('obj_face_export_mode',	{category: 'export', value: 'both', type: 'select', options: {
		both: tl('settings.obj_face_export_mode.both'),
		tris: tl('settings.obj_face_export_mode.tris'),
		quads: tl('settings.obj_face_export_mode.quads'),
	}});
	new Setting('animation_sample_rate',{category: 'export', value: 24, type: 'number', min: 1, max: 640});
	new Setting('model_export_scale',	{category: 'export', value: 16, type: 'number', min: 0.0001, max: 4096});
	new Setting('sketchfab_token', 		{category: 'export', value: '', type: 'password'});
	new Setting('credit', 				{category: 'export', value: 'Made with Blockbench', type: 'text'});

	//Community（#81：社区版改原版操作的功能开关。原设计「默认开启=社区版行为，关闭=恢复上游行为」；
	// 用户要求「全部默认关闭」，故下列既有开关（含 4 个组主开关与 1 个锁定显隐成员）的默认值已翻转为
	// 关闭 = 默认走上游行为，用户按需在 设置 → 社区版功能 里逐项开启。只改默认值，不动门控逻辑。
	// 组主开关（community_group_*）：关闭整组时成员设置读取为 false（成员自身值保留，
	// 重新开组后恢复）；组 onChange 重放成员 onChange 使行为在对话框外切换时也即时生效。
	function communityGroupOnChange(group_id) {
		return function() {
			for (let id in settings) {
				let member = settings[id];
				if (member.group === group_id && typeof member.onChange === 'function') {
					member.onChange(member.value);
				}
			}
			if (Settings.dialog && Settings.dialog.content_vue) Settings.dialog.content_vue.$forceUpdate();
		};
	}

	// 默认关闭（用户要求全部默认关）
	new Setting('community_group_timeline', {category: 'community', value: false, onChange: communityGroupOnChange('community_group_timeline')});
	new Setting('community_timeline_click_seek', {category: 'community', value: false, group: 'community_group_timeline'});
	new Setting('community_timeline_double_click_keyframe', {category: 'community', value: false, group: 'community_group_timeline'});
	new Setting('community_timeline_shift_range_select', {category: 'community', value: false, group: 'community_group_timeline'});
	new Setting('community_timeline_clickthrough_playhead', {category: 'community', value: false, group: 'community_group_timeline', onChange(value) {
		document.body.classList.toggle('community_clickthrough_playhead', !!value);
	}});
	document.body.classList.toggle('community_clickthrough_playhead', !!settings.community_timeline_clickthrough_playhead.value);
	// ctrl+点击关键帧循环切换插值类型 / shift+点击删除关键帧（纯点击生效，不抢占拖拽）
	new Setting('community_keyframe_ctrl_click_interpolation', {category: 'community', value: false, group: 'community_group_timeline'});
	new Setting('community_keyframe_shift_click_delete', {category: 'community', value: false, group: 'community_group_timeline'});
	new Setting('community_keyframe_density_culling', {category: 'community', value: false, group: 'community_group_timeline', onChange() {
		if (typeof Timeline !== 'undefined' && Timeline.vue) Timeline.vue.$forceUpdate();
	}});
	new Setting('community_ruler_step_candidates', {category: 'community', value: false, group: 'community_group_timeline', onChange() {
		if (typeof Animator !== 'undefined' && Animator.open && typeof Timeline !== 'undefined' && Timeline.vue) Timeline.vue.updateTimecodes();
	}});

	// 默认关闭（用户要求全部默认关）
	new Setting('community_group_outliner', {category: 'community', value: false, onChange: communityGroupOnChange('community_group_outliner')});
	new Setting('community_animate_group_multi_select', {category: 'community', value: false, group: 'community_group_outliner'});
	// 反馈#421：锁定即冻结当前显隐（原 #254 / #265 那两个互相抵消的开关已合并为本项，唯一开关）。
	// 开启时锁定节点连同它此刻的显隐状态一起锁住：大纲眼睛、可见性快捷键、集合显隐都不再改写它，
	// 隐藏祖先组也不再连带改写锁定后代的显隐；解锁后清空快照、恢复联动。
	// 默认关闭（用户要求全部默认关，与服务端实际默认值一致：value: false = 走上游行为）：
	// 关闭时锁定只阻止选择与变换，显隐操作照常生效。生效点见 outliner.js toggleElementProperty /
	// dragToggle / updateVisibility，collections.ts toggleVisibility / isolateVisibility，
	// outliner_node.ts isEffectivelyVisible()（合批路径同口径）。
	new Setting('community_locked_keep_visibility', {category: 'community', value: false, group: 'community_group_outliner', onChange() {
		if (typeof Canvas !== 'undefined') Canvas.updateVisibility();
	}});
	// 反馈#154：组隐藏固定级联到全部后代（恢复上游行为），原先的「直属限定」模式已移除。
	// #130：大纲常驻父子结构树线；关闭后回退为仅选中路径显示（#87 行为）
	new Setting('community_outliner_tree_lines', {category: 'community', value: false, group: 'community_group_outliner', onChange(value) {
		document.body.classList.toggle('community_outliner_tree_lines', !!value);
	}});
	document.body.classList.toggle('community_outliner_tree_lines', !!settings.community_outliner_tree_lines.value);

	// 默认关闭（用户要求全部默认关）
	new Setting('community_group_animations', {category: 'community', value: false, onChange: communityGroupOnChange('community_group_animations')});
	new Setting('community_animation_list_multi_select', {category: 'community', value: false, group: 'community_group_animations'});
	new Setting('community_playhead_wrap_effective_length', {category: 'community', value: false, group: 'community_group_animations'});

	// 默认关闭（用户要求全部默认关）
	new Setting('community_group_paint', {category: 'community', value: false, onChange: communityGroupOnChange('community_group_paint')});
	new Setting('community_paint_fill_multi_select', {category: 'community', value: false, group: 'community_group_paint', onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	new Setting('community_mirror_paint_block_matching', {category: 'community', value: false, group: 'community_group_paint'});
	// 反馈#163：超大选择集暂停 UV 显示的上限开关（关闭后始终显示全部 UV，大选择集可能卡顿）
	new Setting('community_paint_uv_display_cap', {category: 'community', value: false, group: 'community_group_paint', onChange() {
		if (typeof UVEditor !== 'undefined' && UVEditor.vue) UVEditor.vue.$forceUpdate();
	}});

	// 反馈#328：笔刷直径的调整方式只保留一种，由下拉框选择（原来两条独立开关可同时开启）。
	// - alt_drag：Alt + 右键拖动（反馈#230，原「Alt + 右键拖动笔刷直径」）
	// - ctrl_wheel：Ctrl + 滚轮（反馈#321/#324，原「Ctrl + 滚轮调整笔刷大小」）
	// - none：都不启用（Ctrl + 滚轮回到缩放）
	// 默认关闭（用户要求全部默认关）：默认 none = 不做任何笔刷直径调整，两种方式都退回上游行为。
	// 老版本两条开关的值在这里迁移一次：老的「Alt + 右键拖动」若是开启的就沿用 alt_drag
	// （老用户已固化的选择不抹掉；只改新装/未固化时的默认值，不新增迁移代码）。
	// 生效入口见 painter.js startBrushSizeDrag() / handleBrushSizeWheel()，两处对未知值一律按「不启用」处理。
	const legacy_brush_size_drag = Settings.stored?.community_brush_size_rmb_drag?.value === true;
	new Setting('community_brush_size_adjust', {
		category: 'community',
		value: legacy_brush_size_drag ? 'alt_drag' : 'none',
		type: 'select',
		group: 'community_group_paint',
		options: {
			alt_drag: tl('settings.community_brush_size_adjust.alt_drag'),
			ctrl_wheel: tl('settings.community_brush_size_adjust.ctrl_wheel'),
			none: tl('settings.community_brush_size_adjust.none'),
		},
	});
	// 反馈#248：Alt + 右键拖动的灵敏度（1~20，默认 10 = 原实现灵敏度（每 4px 一格）的 1/5，即每 20px 一格）。
	// 只对「Alt + 右键拖动」这一种调整方式生效，其它方式下这一项不起作用。
	new Setting('community_brush_size_drag_sensitivity', {category: 'community', value: 10, type: 'number', min: 1, max: 20, step: 1, group: 'community_group_paint'});

	// 反馈#228：顶点捕捉时是否把「与其它块的相交点」也作为捕捉候选（默认关闭，保持上游行为）。
	// 开启后仅在顶点捕捉工具激活时生效，见 vertex_snap.js addIntersectionVertices()。
	// 反馈#239：定义顺序决定设置页的显示顺序，这里排在「绘画」组全部成员之后——它属于编辑/建模，
	// 夹在绘画组成员之间会被误读成绘画开关（且它并不受绘画组主开关控制）。
	new Setting('community_vertex_snap_intersections', {category: 'community', value: false, onChange() {
		if (typeof Toolbox !== 'undefined' && Toolbox.selected?.id === 'vertex_snap_tool' && typeof Vertexsnap !== 'undefined') Vertexsnap.select();
	}});

	// 反馈#327：顶点捕捉时是否把「像素网格交叉点」也作为捕捉候选（默认关闭）。
	// 与「相交点」同一套开关形态，仅顶点捕捉工具激活时生效，见 vertex_snap.js addPixelGridVertices()。
	new Setting('community_vertex_snap_pixel_grid', {category: 'community', value: false, onChange() {
		if (typeof Toolbox !== 'undefined' && Toolbox.selected?.id === 'vertex_snap_tool' && typeof Vertexsnap !== 'undefined') Vertexsnap.select();
	}});

	// 反馈#346：顶点捕捉平移组内元素时，所选组的枢轴点是否跟着一起平移（默认关闭，保持上游语义：
	// 枢轴点留在原地）。生效点见 vertex_snap.js moveElements() → computeGroupParentDelta()。
	new Setting('community_vertex_snap_group_pivot_follow', {category: 'community', value: false});
	// 反馈#436：顶点与枢轴点重合时优先选择顶点还是枢轴点（默认关闭：重合时取枢轴点）。
	// 生效点见 vertex_snap.js resolveCoincidentVertexPick() / canvasClick()。
	new Setting('community_vertex_snap_prefer_vertex', {category: 'community', value: false});
	// 反馈#437：查看备份对话框是否在右侧显示所选备份的初始角度缩略图（默认关闭，保持原版对话框）。
	// 生效点见 desktop.ts view_backups 动作。
	new Setting('community_backup_preview', {category: 'community', value: false});

	// 默认关闭（用户要求全部默认关）：粘贴结构时不携带贴图，回到上游行为。
	new Setting('community_paste_with_textures', {category: 'community', value: false});
	// 反馈#193/#200：工具栏六个「旋转 X/Y/Z 轴 90°」按钮以什么为枢轴。
	// 关闭（默认，上游行为）= 居中网格格式绕世界原点、骨架构型绕首个选中组枢轴、其余绕首个选中元素枢轴；
	// 开启 = 每个被旋转的子树绕自身枢轴自转（选组绕该组枢轴、选单个方块绕该方块 origin）。
	// 旋转轴方向跟随「旋转空间」工具栏选项（全局/父级/自身，见 transform.js getRotate90Space）。
	new Setting('community_rotate_own_pivot', {category: 'community', value: false});
	// 反馈#376：翻转（工具栏「翻转 X/Y/Z」与「就地翻转 X/Y/Z」）时是否忽略父组的旋转，
	// 按世界坐标轴做真实镜像。关闭（默认）= 上游行为：在方块自己的局部坐标系里镜像。
	// 生效点见 transform.js flipCubeIgnoringGroupRotation()（方块；组/网格仍按原行为）。
	new Setting('community_flip_ignore_group_rotation', {category: 'community', value: false});
	// 反馈#383：尺寸的「自身轴锁定」——开启后元素面板的尺寸滑条与视口里的尺寸 gizmo 都沿「第一个选中」的
	// 组/方块的自身轴缩放；每个方块只改自己沿该轴的厚度、厚度围绕自身中心变化，方块之间不移动（方案②）。
	// 关闭（默认）= 上游行为：沿 gizmo/模型坐标轴缩放。生效点见 transform.js resizeOnAxis()（滑条层）
	// 与 transform/edit_transform.js 的 resize_tool.onMove 锁分支（gizmo 层），两层读同一个值。
	// 工具条上与它同名的锁按钮是 BarItems.size_slider_local_axis_lock（反馈#403：按钮不再反写本开关，
	// 这里只做「设置 → 按钮」单向同步，不落盘）。
	new Setting('community_size_axis_lock', {category: 'community', value: false, onChange(value) {
		if (typeof BarItems !== 'undefined' && BarItems.size_slider_local_axis_lock) {
			BarItems.size_slider_local_axis_lock.value = !!value;
			if (typeof BarItems.size_slider_local_axis_lock.updateEnabledState === 'function') BarItems.size_slider_local_axis_lock.updateEnabledState();
		}
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 反馈#426：尺寸缩放的第三种方式「按方块自身对称并衔接交界」的总闸。开启时缩放对话框的缩放方式
	// 多出第三项：每个方块绕自身中心对称缩放，原本相邻的方块重新首尾贴合，整段选择保持原中心位置；
	// 关闭（默认）= 对话框只有原版两项（元素枢轴 / 选择中心），残留的第三项按「元素枢轴」处理。
	// 生效点见 scale.ts getScalePivotOptions() / getActiveScalePivot()；本项没有独立按钮或 Action。
	new Setting('community_size_own_scale_stitch', {category: 'community', value: false});
	// 反馈#303：「跟随」空间模式（#275/#281/#290/#294）做成社区版开关，默认关闭。
	// 关闭时移动/旋转工具栏的下拉里不出现「跟随」、已选中的跟随态回落全局、跟随源清空；
	// 生效点见 transform.js 两个 BarSelect 的 follow 选项条件与 follow_space.ts isFollowSelected()。
	new Setting('community_follow_space', {category: 'community', value: false, onChange() {
		if (typeof FollowSpace !== 'undefined') FollowSpace.applySetting();
	}});
	// 默认关闭（用户要求全部默认关）：拖动标签只排序，不分组。
	new Setting('community_tab_groups', {category: 'community', value: false, onChange() {
		if (typeof Interface !== 'undefined' && Interface.tab_bar) Interface.tab_bar.$forceUpdate();
	}});

	// ── 新增功能的正式开关，全部「默认关闭」（不加 group，各自单独成项）──
	// 门控是两层：① Action 的 condition 里读 Settings.get()，菜单项在打开时按 condition 过滤、
	// 工具栏按钮随 BARS.updateConditions() 立即更新；② 执行函数首行再挡一次，防止快捷键、
	// 右键菜单等旁路入口把功能直接跑起来。
	// 宏库（记住导入/保存过的宏文件）：默认关闭。生效点 macro_recorder.ts 面板宏库区块
	// （template v-if，:1398）、启动读盘（restoreLibrary，函数内守卫在 macro_recorder.ts restoreLibrary，
	// 调用点在 setup_settings.js 末尾——两个开关注册完之后，见本文件末尾的 反馈#413 注释）。
	new Setting('community_macro_library', {category: 'community', value: false, onChange(value) {
		if (typeof MacroRecorder == 'undefined') return;
		// 打开开关时补读一次上次记住的宏文件（关闭期间不读盘、面板也不显示宏库区块）
		if (value) MacroRecorder.restoreLibrary();
		MacroRecorder.changed();
	}});
	// 智能对象：默认关闭。生效点 io/smart_object.ts 四个 Action 的 condition + 执行函数守卫。
	new Setting('community_smart_object', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 负尺寸描边：默认关闭。生效点 outliner/types/cube.js 的 Action negative_outline
	// （菜单栏 编辑 → 添加元素区 的入口随之隐藏）。
	new Setting('community_negative_outline', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 检测完全重叠的方块：默认关闭。生效点 validator.js 的 Action check_overlapping_cubes。
	new Setting('community_overlap_check', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 转换为方块（网格 → 方块）：默认关闭。生效点 modeling/mesh_editing.js 的 Action
	// convert_mesh_to_cubes（菜单栏 工具 的入口随之隐藏）。
	new Setting('community_convert_mesh_to_cubes', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 分辨率转换：默认关闭。生效点 modeling/resolution_convert.js 的 Action convert_resolution
	// （菜单栏 文件 的入口随之隐藏）。
	new Setting('community_resolution_convert', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 折叠/展开所有子分组：默认关闭。生效点 outliner/types/group.js 的 Action
	// collapse_group_children / unfold_group_children（右键菜单入口随之隐藏）。
	new Setting('community_group_fold_all', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 删除空分组：默认关闭。生效点 outliner/types/group.js 的 Action delete_empty_groups
	// （大纲右键菜单与工具栏入口随之隐藏/禁用）。
	new Setting('community_delete_empty_groups', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 新建组沿用父组名：默认关闭。生效点 outliner/types/group.js 的 Action add_group
	// （仅当目标父级确实是分组时，新组名改成 父组名+数字，再交给 createUniqueName 保证唯一）。
	new Setting('community_group_name_from_parent', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 组隐藏级联隐藏后代：默认关闭。反馈#406 后本开关只剩「恢复语义」——隐藏方向一律级联
	// （outliner.js dragToggle / toggleElementProperty，组骨骼恒可见，见 types/group.js），
	// 关闭 = 再点组的眼睛时按各自原值还原后代（不破坏个别元素原本的隐藏），开启 = 一律恢复为可见。
	new Setting('community_group_hide_cascade', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
		if (typeof Canvas !== 'undefined' && Canvas.scene) Canvas.updateVisibility();
	}});
	// 组锁定级联与单独解锁：默认关闭。生效点 outliner.js dragToggle() 的 key='locked' 级联分支
	// （关闭时点组的锁只锁该行本身，组内块仍可选中/移动＝原版语义）。
	new Setting('community_group_lock_cascade', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 快捷键「切换可见」对组生效：默认关闭。生效点 outliner.js toggleElementProperty() 首部的节点收集
	// （仅开启时把 Group.multi_selected 并进目标列表）；入口 Toggle 为 transform.js 的 toggle_visibility，
	// 它的 onChange 走同一个函数，故一处守卫即可覆盖快捷键与工具栏两条路径。
	new Setting('community_toggle_visibility_group', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 集合独显：默认关闭。生效点 collections.ts Collection.isolateVisibility() 首行守卫
	// 与集合行眼镜按钮的 v-if（关闭时按钮不渲染，右键/Action 侧无其它入口）。
	new Setting('community_collection_solo', {category: 'community', value: false, onChange() {
		refreshCollectionsPanel();
	}});
	// 集合信息导入/导出：默认关闭。生效点 collections.ts 的 Action export_collections / import_collections
	// （condition 里读开关，集合右键菜单项随之隐藏；执行函数首行再挡一次）。
	new Setting('community_collection_io', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 集合右键不再顶掉大纲选择：默认关闭。生效点 collections.ts Collection.showContextMenu()
	// （关闭时回到上游语义：右键会 clickSelect 把集合内容选进大纲）。
	new Setting('community_collection_keep_selection', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 像素网格跟随旋转：默认关闭。生效点 ① cube.js Cube.updatePixelGrid() 与 mesh.js Mesh.updatePixelGrid()
	// 的网格盒创建分支（开启时网格盒持续跟随世界矩阵，关闭时冻结在创建姿态）；
	// ② cube_batcher.ts 合批跳过分支（关闭时不为 grid_box 等 gizmo 子节点重组矩阵）。
	// 切换开关时直接作用到已存在的网格盒，无需重建网格。
	new Setting('community_pixel_grid_follow_rotation', {category: 'community', value: false, onChange(value) {
		applyPixelGridFollowRotation(!!value);
	}});
	// 自身位置/旋转轴锁定：默认关闭。两个工具条 Toggle（position_slider_local_axis_lock /
	// rotation_slider_local_axis_lock）各自独立表示「锁/不锁」，只做「设置 → 按钮」单向同步；
	// 反馈#403：以前它们以 linked_setting 反写本开关并 saveLocalStorages()，点按钮取消锁定就把功能
	// 持久化成关、入口随即消失，故反写通道已去掉（本开关只是功能总闸）。
	// 读取点（transform.js 的 rotate90 自身轴锁帧、getAxisLockReference、位置/旋转滑条与
	// edit_transform.js gizmo）统一经 axisLockActive() 读同一个值，关闭时一律视为未锁定。
	new Setting('community_axis_lock_own_transform', {category: 'community', value: false, onChange(value) {
		if (typeof BarItems === 'undefined') return;
		['position_slider_local_axis_lock', 'rotation_slider_local_axis_lock'].forEach(id => {
			let toggle = BarItems[id];
			if (!toggle) return;
			toggle.value = !!value;
			toggle.updateEnabledState();
		});
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});

	// ── 第三批：绘画/贴图相关功能的正式开关（同样全部默认关闭、各自单独成项、不加 group）──
	// 本批多为「工具选项 / 对话框选项 / 侧边菜单项」，没有 Action 入口，故门控挂在两处：
	// ① 选项/菜单项是否出现（ToolConfig form 的 condition、Dialog form 的 condition、侧边菜单条目过滤）；
	// ② 行为执行点首行的开关守卫（工具选项在对话框里被勾过、开关随后被关掉时，残留值不再生效）。
	//
	// 镜像绘画「轴面对称」：默认关闭。生效点 ① 镜像绘画对话框里 plane 选项的 condition；
	// ② painter.js getMirrorPaintTargets() 与 Painter.mirrorCenters() 的 use_plane 判定
	// （关闭时轴面偏移不参与镜面位置，退回模型中线）；③ Painter.getPlaneMirrorTarget() 首行。
	new Setting('community_mirror_paint_axis_plane', {category: 'community', value: false, onChange(value) {
		if (!value) clearMirrorPaintToolOption('plane');
		refreshMirrorPaintToolConfig();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 镜像绘画「物理镜像（世界空间）」：默认关闭（对话框里该项本身默认也未勾选）。
	// 生效点 ① 物理镜像选项的 condition；② getMirrorPaintTargets() 的物理分支；
	// ③ Painter.mirrorCenters() 的轴面口径（物理镜像也吃轴面偏移）。
	new Setting('community_mirror_paint_physical', {category: 'community', value: false, onChange(value) {
		if (!value) clearMirrorPaintToolOption('physical');
		refreshMirrorPaintToolConfig();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 选区工具「所选块」子模式：默认关闭。生效点 ① 选区工具侧边菜单条目过滤（关闭时该项不出现）；
	// ② painter.js setSelectionToolMode() 首行（侧边菜单之外的子快捷键等旁路切进来也退回矩形）；
	// ③ Painter.isBlockSelectMode() 与 Painter.selectBlockFaces() 首行（update_selection 等路径不生效）。
	new Setting('community_selection_tool_block_mode', {category: 'community', value: false, onChange(value) {
		if (!value) resetSelectionToolBlockMode();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 新建贴图「保留当前 UV 大小」：默认关闭。生效点 ① 新建贴图对话框里该选项的 condition；
	// ② texture_generator.js generateTemplate() 的 uv_lock 分支（options.keep_uv_size 需同时满足开关）。
	new Setting('community_texture_generator_keep_uv', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 「清除未引用的像素」：默认关闭。生效点 ① 向模板追加元素对话框里该选项的 condition；
	// ② generateTemplate() 里 append_occupancy_snapshot 的启用条件（关闭时不建快照，旧像素原样保留）。
	new Setting('community_texture_generator_clear_unused', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 追加元素对话框的选项记忆：默认关闭。生效点 ① appendToTemplateDialog() 只在开启时读上次的记忆
	// （关闭时每次打开都是默认值）；② onConfirm 只在开启时写回 StateMemory。
	new Setting('community_texture_generator_remember_options', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 追加模板「目标贴图缩略图」：默认关闭。生效点 appendToTemplateDialog() 的 onBuild / onFormChange
	// （关闭时不把 48×48 缩略图画布插进对话框，下拉切换也不刷新它）。
	new Setting('community_texture_generator_template_thumb', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 导入序列帧（贴图帧）：默认关闭。生效点 sequence_frames.js 的 Action import_sequence_frames
	// 的 condition（菜单栏 文件 → 导入 的入口随之隐藏）＋ 执行函数首行守卫。
	new Setting('community_sequence_frames_import', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});

	// ── 第四批：序列帧 / 参考图 / 绘画补救类功能的正式开关（同样全部默认关闭、不加 group）──
	// 从剪贴板导入序列帧：默认关闭。生效点 ① sequence_frames.js 的 Action
	// import_sequence_frames_clipboard 的 condition（菜单栏 文件 → 导入 的入口随之隐藏）；
	// ② 执行函数首行守卫（快捷键/命令面板等旁路入口不生效）。
	new Setting('community_sequence_frames_clipboard', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 序列帧「模型帧」模式：默认关闭。生效点 ① 导入序列帧对话框的「导入模式」只保留「序列帧（贴图）」，
	// 即 openDialog() 里按开关决定是否登记 model 选项；② openDialog() 丢弃 preset_model（.bbmodel 预置模型入口）；
	// ③ importModelFrames() / prepareModelImport() / runModelImport() 首行守卫。
	new Setting('community_sequence_frames_model_mode', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 序列帧「单面导入」：默认关闭。生效点 ① 对话框 single_face 选项的 condition；
	// ② importStripFrames() 里生成面时的 single_face 判定（残留勾选不再生效，底面回到镜像 UV）。
	new Setting('community_sequence_frames_single_face', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 参考图裁切：默认关闭。生效点 ① 参考图悬浮工具栏的裁切按钮（ReferenceImage.update() 里按开关隐藏）；
	// ② 参考图右键菜单的「裁切」项 condition；③ 属性对话框里的四边像素裁切字段 condition；
	// ④ ReferenceImage.enterCropMode() 首行守卫（已进入裁切态时关闭开关则由 onChange 退出）。
	new Setting('community_reference_crop', {category: 'community', value: false, onChange(value) {
		if (!value) exitAllReferenceCropModes();
		refreshReferenceImages();
	}});
	// 跨工程复制参考图：默认关闭。生效点 ① copyReferenceImage() 首行守卫（不写剪贴板、不暂存副本）；
	// ② getCopiedReferenceImage() 首行守卫；③ pasteCopiedReferenceImage() 首行守卫；
	// ④ 参考图右键菜单的 copy/paste 项与 Action paste_reference_image 的 condition（工具栏按钮随之隐藏）。
	new Setting('community_reference_copy_across', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 对称纹理：默认关闭。生效点 painter.js 的 Action paint_symmetric_texture 的 condition
	// （笔刷工具栏/UV 右键菜单入口随之隐藏）＋ 执行函数首行守卫。
	new Setting('community_paint_symmetric_texture', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 面内镜像复制：默认关闭。生效点 painter.js 的 Action paint_face_mirror_copy 的 condition
	// （笔刷工具栏/UV 右键菜单入口随之隐藏）＋ 执行函数首行守卫。
	new Setting('community_paint_face_mirror_copy', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 填充模式「同色替换」：默认关闭。生效点 ① painter.js fill_mode BarSelect 里 same_color 选项的
	// condition（下拉里不出现该项）；② Painter.useFilltool() 首部把残留的 same_color 归一为上游的
	// color 模式（关闭时不再按元素 UV 覆盖区域做同色替换）；③ onChange 把已停在 same_color 的下拉收敛到 color。
	new Setting('community_paint_fill_replace_same', {category: 'community', value: false, onChange(value) {
		if (!value && typeof BarItems !== 'undefined' && BarItems.fill_mode && BarItems.fill_mode.value === 'same_color') {
			BarItems.fill_mode.set('color');
		}
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});

	// ── 第五批：动画 / 自定义 Molang 相关功能的正式开关（同样全部默认关闭、各自单独成项、不加 group）──
	// 动画器「关闭其他」：默认关闭。生效点 ① timeline_animators.js 动画器右键菜单项
	// collapse_other_animators 的 condition（关闭时右键菜单里不出现该项）；② 该项 click 首行守卫。
	new Setting('community_animator_solo_others', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 删除无对应组的帧：默认关闭。生效点 ① animation.js 的 Action delete_unused_animators 的 condition
	// （菜单栏 动画 → 该条目与时间轴工具栏同名按钮都随之隐藏，二者指向同一 Action）；② 执行函数首行守卫。
	new Setting('community_delete_unused_animators', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 播放参数记忆：默认关闭。生效点 ① timeline.js 启动时是否从 StateMemory 恢复上次的播放速度
	// 与循环播放开关；② 滑条 slider_animation_speed 变更时是否写回记忆；③ 循环播放 Toggle 变更时是否落盘。
	// 关闭时只是不读写记忆：播放本身、滑条与循环开关照常工作（每次启动回到默认值）。
	new Setting('community_playback_settings_memory', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 更改动画速度对话框记忆：默认关闭。生效点 ① animation.js change_animation_speed 打开时是否读上次的
	// 速度/吸附；② onConfirm 是否写回 StateMemory。关闭时对话框本身照常工作（每次从 1× 与默认吸附开始）。
	new Setting('community_animation_speed_dialog_memory', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 项目自定义 Molang：默认关闭。生效点 ① util/molang.ts getCustomMolangDefinitions()（关闭时项目定义
	// 不进入生效列表：表达式展开按未定义处理、不抛错，自动补全 n./new. 不再提示，手册里也不出现该分组）；
	// ② animations/custom_molang.js 的 Action create_custom_molang 的 condition（高级 molang 面板工具栏按钮随之隐藏）
	// 与 openCustomMolangDialog() 首行守卫；③ animation_mode.js 面板「自定义 Molang」区的 v-if。
	new Setting('community_custom_molang', {category: 'community', value: false, onChange() {
		if (typeof clearCustomMolangCache === 'function') clearCustomMolangCache();
		if (typeof Animator !== 'undefined' && Animator.preview) Animator.preview();
		refreshAdvancedMolangPanel();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// Molang 手册：默认关闭。生效点 ① animations/molang_manual.ts 的 Action open_molang_manual（高级 molang
	// 面板工具栏按钮）与 molang_manual（菜单栏 帮助 → Molang 手册）的 condition；② 两者的 click 守卫；
	// ③ openMolangManual() 首行守卫（手册本身就是 Dialog，关闭时不创建它即等价于面板不出现）。
	new Setting('community_molang_manual', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 插件注册自定义 Molang：默认关闭。生效点 ① api.ts 的 Blockbench.registerCustomMolang 注册入口
	// （关闭时静默返回 null：不抛异常打断插件加载、不登记定义）；② util/molang.ts registerCustomMolang 首行
	// 同一守卫（内部调用也不生效）；③ getCustomMolangDefinitions() 关闭时不返回插件注册的定义。
	new Setting('community_plugin_custom_molang', {category: 'community', value: false, onChange() {
		if (typeof clearCustomMolangCache === 'function') clearCustomMolangCache();
		if (typeof Animator !== 'undefined' && Animator.preview) Animator.preview();
		refreshAdvancedMolangPanel();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});

	// ── 第六批：动画 / 粒子 / 声音（资产面板与效果帧）相关功能的正式开关（同样全部默认关闭、各自单独成项、不加 group）──
	// 自定义 Molang 变量表：默认关闭。生效点 ① 高级 molang 面板「自定义 Molang 变量」整区 v-if
	// （animation_mode.js 模板，开关值走 panel data 的镜像字段 community_variable_table_on，由
	// syncCommunityMolangSettings() 写入）＋ 变量表各方法（增/改/删、自动扫描、引用计数菜单）首行守卫；
	// ② animations/molang_editor.ts 的 molangVariableMenuEntries()（右键不出现「添加到项目变量」）
	// 与 addProjectCustomVariable() 首行守卫；③ lib/molang-prism-syntax.js 的
	// updateCustomMolangVariableHighlight()（关闭时表内名字不做橙色高亮）。
	// 工程里的 Project.custom_molang_variables 原样保留，重新开启即恢复显示与高亮。
	new Setting('community_molang_variable_table', {category: 'community', value: false, onChange() {
		refreshAdvancedMolangPanel();
		if (typeof updateCustomMolangVariableHighlight == 'function') updateCustomMolangVariableHighlight();
	}});
	// 粒子面板：默认关闭。生效点 ① Panel('particles') 的 condition（关闭时该面板不出现在侧栏面板列表里，
	// 面板容器由 updateSidebarOrder() 摘掉；面板 Vue 实例与工程里的 Project.particles 都不动）；
	// ② 两个导入入口：Action import_particle 的 condition（按钮/菜单项随之隐藏）与 click 首行守卫。
	new Setting('community_particle_panel', {category: 'community', value: false, onChange() {
		refreshEffectAssetPanels();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 声音面板：默认关闭。生效点 ① Panel('sounds') 的 condition（同上，Project.sounds 原样保留）；
	// ② Action import_sound 的 condition 与 click 首行守卫；③ 全局音频拖放的
	// Blockbench.addDragHandler('sound_asset') 的 condition（关闭时拖入音频不再进资产表）。
	new Setting('community_sound_panel', {category: 'community', value: false, onChange() {
		refreshEffectAssetPanels();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 缺失粒子重导：默认关闭。生效点 effect_assets.js 粒子面板条目的「缺失」红色标记与点击重新导入
	// （particle_component 的 reimport_on prop，由面板 data 的镜像字段 missing_reimport_on 驱动）。
	// 关闭时缺失条目不标红、点击没有动作；右键菜单的「更换粒子文件」属于粒子面板本身，不受影响。
	new Setting('community_missing_particle_reimport', {category: 'community', value: false, onChange() {
		refreshEffectAssetPanels();
	}});
	// 粒子/音频关键帧可填路径：默认关闭。生效点 ① keyframe.js 关键帧面板 applyFileRef()
	// （关闭时该输入按普通文本写回：不按工程目录解析相对路径、也不加载文件，见上游语义）；
	// ② 该输入框的相对路径占位提示（keyframe 面板 data 的镜像字段 effect_frame_path_on）。
	// 已有的绝对路径/uuid 引用与上传按钮选择的文件不受影响，普通关键帧编辑也不受影响。
	new Setting('community_effect_frame_path', {category: 'community', value: false, onChange() {
		refreshKeyframePanel();
	}});
	// 动画控制器画布工具栏：默认关闭。生效点 ① 画布右上角工具条 .ac_canvas_tools 的 v-if
	// （animation_controllers 面板 data 的镜像字段 community_canvas_tools_on，由
	// syncCommunityCanvasToolsSetting() 写入）＋ zoomToFit()/autoLayout()/addState() 首行守卫；
	// ② 状态节点右键「添加过渡」项（Prototype.menu 的 add_transition）与连线右键
	// 「重置曲率」项（connectionContextMenu）的 condition。
	new Setting('community_animator_canvas_tools', {category: 'community', value: false, onChange() {
		refreshAnimationControllerCanvasTools();
	}});
	// 合并到上方动画：默认关闭。生效点 animation.js 的 Animation.prototype.menu 里
	// menu.animation.merge_into_above 一项的 condition（关闭时该右键项不出现）与 click 首行守卫。
	// 「合并动画…」对话框（Action merge_animation）是上游功能，不受本开关影响。
	new Setting('community_merge_into_animation_above', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});

	// ── 第七批：界面 / 插件相关功能的正式开关（同样全部默认关闭、各自单独成项、不加 group）──
	// 动画控制器操作可改键：默认关闭。生效点 ① animation_controllers.js 的 8 个 KeybindItem 的 condition
	// （设置 → 键盘 → 动画 里不列出这些条目，keybinding.ts 的列表按 condition 过滤 KeybindItem）；
	// ② 画布交互读键位时统一经 acKeybind()：关闭时只用内置默认键位（与本功能加入前的硬编码行为一致），
	// 用户自定义的键位不生效；③ onChange 让键盘设置窗口立即重算列表。
	// 关闭不等于画布不能操作：移动节点/框选/平移/缩放照常可用，只是键位不可改。
	new Setting('community_animator_keybindings', {category: 'community', value: false, onChange() {
		refreshKeybindingsWindow();
	}});
	// 帮助菜单社区版入口：默认关闭。生效点 menu_bar.ts 帮助菜单里的「社区版问题反馈」菜单项，以及
	// community_features（社区版功能手册）/ community_changelog（社区版更新日志）两个 Action 的 condition
	// ＋ 执行函数首行守卫。菜单项在打开时按 condition 求值，所以无需额外刷新。
	// Molang 手册属于 community_molang_manual，不受本开关影响。
	new Setting('community_help_menu_entry', {category: 'community', value: false, onChange() {
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 宏录制与批量重放（主功能）：默认关闭。生效点 ① macro_recorder.ts 的 Panel('macro') condition
	// （面板不进「视图 → 面板」列表，容器由 updateInterfacePanels() 从侧栏摘下）；
	// ② 8 个 macro_* Action 的 condition ＋ 执行函数（toggleRecord/play/playBatch/save/load/clear）首行守卫；
	// ③ 关闭时正在进行的录制/回放由 MacroRecorder.stopFeature() 收尾。
	// 优先级：宏库（community_macro_library）是本功能的子区——读盘与面板内宏库区块都要求两个开关
	// 同时为开（macro_recorder.ts 的 macroFeatureEnabled()/macroLibraryEnabled()），
	// 即「主功能关闭时子区一律不生效」，子区开关开着也不会单独生效。
	new Setting('community_macro_recorder', {category: 'community', value: false, onChange(value) {
		if (!value && typeof MacroRecorder !== 'undefined') MacroRecorder.stopFeature();
		refreshMacroRecorderPanel();
		if (typeof BARS !== 'undefined') BARS.updateConditions();
	}});
	// 预览场景离线缓存：默认关闭。生效点 preview/scene_cache.ts getPreviewSceneResource() 首行——
	// 关闭时既不读也不写 IndexedDB，直接按上游方式 fetch。预览场景本身照常可用（只是每次启动重新下载）。
	new Setting('community_preview_scene_cache', {category: 'community', value: false});
	// 热更新与手动检查更新：默认关闭。生效点 desktop.ts 的 UpdateManager：
	// ① 启动后的后台检查；② Action check_for_updates 的 condition ＋ check() 首行守卫（帮助菜单入口随之隐藏）；
	// ③ 动态 Action update_available 的 condition 与标题栏按钮的即时摘除（clearUpdateEntry）；
	// ④ 更新后展示更新日志的弹窗。关闭时只是不检查更新、不显示更新入口，不影响应用其它能力。
	// 版本回滚入口 rollback_version 是已下载载荷的恢复通道（不检查更新），不随本开关隐藏。
	new Setting('community_update_checker', {category: 'community', value: false, onChange(value) {
		if (value || typeof UpdateManager === 'undefined') return;
		UpdateManager.clearUpdateEntry();
	}});
	// 设置/快捷键/手册记忆滚动位置与条目：默认关闭。生效点 ① interface/scroll_memory.ts 的 ScrollMemory
	// （save/restore 不读写位置、restore 一律回顶部、不渲染「回到顶部」按钮；容器与 scroll 监听照挂，
	// 以便会话中途打开开关立即生效，见 反馈#408）；② community_features.ts 与
	// animations/molang_manual.ts 的「上次点开的条目」记忆；③ onChange 清掉已记录的位置并摘掉已挂上的
	// 「回到顶部」按钮。关闭时窗口本身照常工作（只是不记/不恢复滚动位置）。
	new Setting('community_scroll_memory', {category: 'community', value: false, onChange(value) {
		if (!value && typeof resetScrollMemory == 'function') resetScrollMemory();
	}});

	// ── 第八批：旋转 90° 两项增强 / 固定世界位置 / 锁定 UV 大小 / 社区版品牌（全部默认关闭、各自单独成项、不加 group）──
	// 旋转 90°：组内带旋转角的子组——默认关闭。关闭时回退上游：六个「旋转 X/Y/Z 轴 90°」按钮只改方块/网格的
	// 坐标与旋转值，组节点（origin / rotation）原地不动。开启后 transform.js rotateSelected() 的组刚体分支
	//（rotateGroupRigid()）才生效：组的 origin 绕枢轴转动、rotation 按 R_A·R·R_A⁻¹ 共轭，带自身旋转角的子组不再错位。
	// 注意：这两项都不隐藏「旋转 90°」按钮本身——关闭只是退化成上游行为，普通的 90° 旋转照常可用。
	// 值在执行时读取，onChange 不需要刷新界面。
	new Setting('community_rotate90_nested_group', {category: 'community', value: false, onChange() {}});
	// 旋转 90°：识别旋转坐标系——默认关闭。关闭时 getRotate90Space() 一律返回 global（只按世界轴旋转，
	// 不读「旋转空间」工具栏选项）；开启后六个 90° 按钮按 全局 / 父级 / 自身 决定旋转轴朝向。
	new Setting('community_rotate90_coordinate_space', {category: 'community', value: false, onChange() {}});
	// 固定世界位置——默认关闭。工具条 Toggle 是 transform.js 的 fixed_world_position（linked_setting 与本开关
	// 双向同步，按钮状态恒与设置一致）。关闭时 ① 按钮处于未按下状态；② 旋转组不再做「后代补偿」
	//（transform.js rotateOnAxis 的 fwp_q_old 捕获点、getRotationUndoAspects、outliner.js 的 adjust_position、
	// edit_transform.js 的 undo 范围都读本开关），即回到上游「旋转组带着子块一起转」。
	new Setting('community_fixed_world_position', {category: 'community', value: false, onChange(value) {
		// 设置页 / 脚本改值时立即同步工具条按钮（按钮点击的反向同步由 Toggle.linked_setting 负责）
		if (typeof BarItems !== 'undefined' && BarItems.fixed_world_position) {
			BarItems.fixed_world_position.value = !!value;
			if (typeof BarItems.fixed_world_position.updateEnabledState === 'function') BarItems.fixed_world_position.updateEnabledState();
		}
	}});
	// 锁定 UV 大小——默认关闭。工具条 Toggle 是 uv.js 的 uv_lock_size（UV 编辑器底部滑块栏），关闭时
	// ① 该锁按钮不出现在滑块栏、UV 编辑器「面属性」的逐面 UV 锁定勾选框也不渲染；
	// ② 元素上已存的 uv_lock 标记不再影响新贴图生成（texture_generator.js 的 uv_lock 分支与 template.locked）。
	new Setting('community_uv_lock_size', {category: 'community', value: false, onChange(value) {
		if (typeof UVEditor === 'undefined') return;
		if (UVEditor.vue) UVEditor.vue.uv_lock_enabled = !!value;
		if (typeof UVEditor.displayTools === 'function') UVEditor.displayTools();
	}});
	// 社区版品牌与图标——默认关闭。生效点 ① 窗口标题后缀（interface.js setProjectTitle：社区版显示
	//「 - Blockbench Community」，关闭时还原上游「 - Blockbench」）；② 标题栏社区版 Logo 的显隐；
	// ③ 关于对话框里的 COMMUNITY EDITION 段落。限制：index.html 的静态标签（<title>、favicon <link>、
	// 标题栏 <img src>）与 assets/logo_text_white.svg、icon.ico 都被社区版原地替换成新资源，
	// 上游原图不在本仓库里，故关闭时只能「隐藏」而不能还原上游字形，详见交付说明。
	new Setting('community_branding', {category: 'community', value: false, onChange(value) {
		applyCommunityBranding(value);
	}});

	// 启动期按当前值收敛一次品牌元素（onChange 只在用户切换时跑）
	if (typeof applyCommunityBranding === 'function') applyCommunityBranding();

	// 反馈#303：启动期按开关收敛一次跟随态（onChange 只在用户切换时跑）
	if (typeof FollowSpace !== 'undefined') FollowSpace.applySetting();

	Blockbench.onUpdateTo('5.0.0', () => {
		settings.antialiasing_bleed_fix.set(true);
	})
	// 反馈#146：这两个快捷键曾经默认开启并被写入 localStorage，仅改默认值不会迁移老配置
	// （Setting 构造优先读 Settings.stored）。升级时一次性重置为关闭，用户仍可手动再开。
	Blockbench.onUpdateTo('5.3.35', () => {
		settings.community_keyframe_ctrl_click_interpolation.set(false);
		settings.community_keyframe_shift_click_delete.set(false);
	})
	// Fail-safe
	setTimeout(() => {
		if (Preview.selected && Preview.selected.renderer.capabilities.isWebGL2 == false) {
			settings.antialiasing_bleed_fix.set(false);
			console.warn('Downgrading settings to support WebGL 1');
		}
	}, 4*1000);
}
/**
 * 社区版开关 community_branding 的即时生效（标题栏 Logo / 窗口标题 / 关于对话框的社区版段落）。
 * 取舍：index.html 的静态标签（<title>、favicon <link>、标题栏 <img src>）在页面加载期就定死了，
 * 且 assets/logo_text_white.svg、favicon.png、icon.ico 都是社区版原地替换掉的二进制/SVG 资源，
 * 上游原图不在本仓库里，所以这里不能「换成上游图」，只能：
 *   ① 窗口标题后缀按开关在「 - Blockbench Community」/「 - Blockbench」之间切换；
 *   ② 关闭时隐藏标题栏那块社区版 Logo（img），开启时恢复显示；
 *   ③ 关于对话框里的 COMMUNITY EDITION 段落按开关显隐（打开中的对话框即刻刷新）。
 * 窗口/任务栏图标（icon.ico）由主进程设置，渲染层无法运行时替换，不在本开关控制范围内。
 */
function applyCommunityBranding(value) {
	const enabled = (value === undefined) ? !!Settings.get('community_branding') : !!value;
	// ② 标题栏 Logo（index.html #corner_logo > img.blockbench_logo）
	let logo = document.querySelector('#corner_logo .blockbench_logo');
	if (logo instanceof HTMLElement) logo.style.display = enabled ? '' : 'none';
	// ① 窗口标题：setProjectTitle() 内部按同一个开关拼后缀，这里只负责重新算一次
	if (typeof setProjectTitle === 'function') setProjectTitle();
	// ③ 关于对话框（component 里的 data 字段 community_branding 控制 COMMUNITY EDITION 段落）
	//    Dialog 上的 Vue 实例字段是 content_vue（5.4.20 实测，Dialog 没有 .vue）
	let about_dialog = (typeof Dialog !== 'undefined') ? Dialog.open : null;
	let about_vue = about_dialog ? (about_dialog.content_vue || about_dialog.vue) : null;
	if (about_vue && ('community_branding' in about_vue)) {
		about_vue.community_branding = enabled;
		if (typeof about_vue.$forceUpdate === 'function') about_vue.$forceUpdate();
	}
}
/**
 * 社区版开关 community_collection_solo 的界面刷新：集合面板行内「独显」按钮是 template 里的 v-if，
 * 需要让该面板 Vue 实例重渲染（$forceUpdate）才会立刻出现/消失。
 */
function refreshCollectionsPanel() {
	if (typeof Interface !== 'undefined' && Interface.Panels && Interface.Panels.collections?.vue) {
		Interface.Panels.collections.vue.$forceUpdate();
	}
}
/**
 * 社区版开关 community_custom_molang / community_plugin_custom_molang 的界面刷新：
 * 高级 molang 面板的「自定义 Molang」区是 template 里的 v-if（按开关与条目数决定）。
 * Settings.get() 不是 Vue 响应式依赖，光靠 $forceUpdate 不会让 computed 重算，
 * 所以先让面板把开关值写进自己的响应式镜像字段（syncCommunityMolangSettings），再强制重渲染。
 */
function refreshAdvancedMolangPanel() {
	let panel = (typeof Panels !== 'undefined' && Panels.advanced_molang)
		|| (typeof Interface !== 'undefined' && Interface.Panels && Interface.Panels.advanced_molang);
	if (!panel || !panel.vue) return;
	if (typeof panel.vue.syncCommunityMolangSettings === 'function') panel.vue.syncCommunityMolangSettings();
	panel.vue.$forceUpdate();
}
/**
 * 社区版开关 community_pixel_grid_follow_rotation 的即时生效：把新值写到已存在的网格盒上
 * （见 cube.js / mesh.js 的 updatePixelGrid 与 cube_batcher.ts 的跳过分支）。
 * 开启时立刻按元素当前姿态重组一次世界矩阵，关闭时冻结在当时的姿态。
 */
function applyPixelGridFollowRotation(enable) {
	if (typeof Outliner === 'undefined' || !Outliner.elements) return;
	if (typeof setPixelGridFollowRotation !== 'function') return;
	Outliner.elements.forEach(element => {
		let box = element.mesh?.grid_box;
		if (!box) return;
		setPixelGridFollowRotation(box, enable);
	});
}
/**
 * 社区版开关 community_mirror_paint_axis_plane / community_mirror_paint_physical 的即时生效：
 * 镜像绘画的对话框是用 ToolConfig（InputForm）建的，条件隐藏由 form.update() 按当前结果重算，
 * 所以开关一变就重算一次显示条件（不派发 change，避免 onFormChange 的副作用再跑一遍）。
 * 关闭时同时把工具选项里的残留值清零（见 clearMirrorPaintToolOption），否则下一次打开对话框时
 * 「全局/局部」会被 !form.physical 一起隐藏，用户看不到任何轴选项。
 */
function refreshMirrorPaintToolConfig() {
	if (typeof BarItems === 'undefined' || !BarItems.mirror_painting) return;
	let form = BarItems.mirror_painting.tool_config?.form;
	if (!form || typeof form.update !== 'function') return;
	form.update(form.getResult());
}
/**
 * 把镜像绘画工具选项里的残留值清零（开关关闭时调用）。工具选项对象是
 * Painter.mirror_painting_options（即 ToolConfig.options），落盘在 localStorage。
 */
function clearMirrorPaintToolOption(key) {
	if (typeof BarItems === 'undefined' || !BarItems.mirror_painting) return;
	let tool_config = BarItems.mirror_painting.tool_config;
	if (!tool_config || !tool_config.options || !tool_config.options[key]) return;
	tool_config.options[key] = false;
	if (typeof tool_config.save === 'function') tool_config.save();
}
/**
 * 社区版开关 community_selection_tool_block_mode 的即时收敛：关闭时若工具正停在「所选块」子模式，
 * 退回矩形选区（侧边菜单里已经没有这一项，不能把工具留在无法退出的状态）。
 */
function resetSelectionToolBlockMode() {
	if (typeof BarItems === 'undefined' || !BarItems.selection_tool) return;
	let tool = BarItems.selection_tool;
	if (tool.mode != 'block') return;
	tool.mode = 'rectangle';
	if (typeof tool.setIcon === 'function') tool.setIcon('select');
	if (typeof BARS !== 'undefined') BARS.updateConditions();
}
/**
 * 社区版开关 community_reference_crop 的即时生效：参考图的悬浮工具栏按钮与四边裁切字段
 * 都在 ReferenceImage.update() / propertiesDialog() 的显示条件里读开关，这里让所有参考图
 * 重画一次（按钮显隐），并把还停在裁切态（crop_mode）的参考图按「取消」退出。
 */
function refreshReferenceImages() {
	if (typeof ReferenceImage === 'undefined' || !(ReferenceImage.all instanceof Array)) return;
	ReferenceImage.all.forEach(ref => {
		if (ref && typeof ref.update === 'function') ref.update();
	});
}
function exitAllReferenceCropModes() {
	if (typeof ReferenceImage === 'undefined' || !(ReferenceImage.all instanceof Array)) return;
	ReferenceImage.all.forEach(ref => {
		if (ref && ref.crop_mode && typeof ref.exitCropMode === 'function') ref.exitCropMode(false);
	});
}
/**
 * 社区版开关的通用面板刷新：Settings.get() 不是 Vue 响应式依赖，直接写进 computed/template 不会随开关
 * 重算（上一批实测过），所以各面板把开关值写进自己的 data 镜像字段（sync_method），这里负责调用它并
 * 强制重渲染一次。面板可能还没被创建（插件域/模式切换），一律用 typeof/存在性判空。
 */
function refreshCommunityPanelVue(panel_id, sync_method) {
	let panel = (typeof Panels !== 'undefined' && Panels && Panels[panel_id])
		|| (typeof Interface !== 'undefined' && Interface.Panels && Interface.Panels[panel_id]);
	if (!panel || !panel.vue) return;
	if (sync_method && typeof panel.vue[sync_method] === 'function') panel.vue[sync_method]();
	panel.vue.$forceUpdate();
}
/**
 * 社区版开关 community_particle_panel / community_sound_panel / community_missing_particle_reimport 的
 * 即时生效：粒子/声音面板的 condition 里读开关，updateSidebarOrder() 会按条件把面板容器从侧栏挂上/摘掉
 * （面板 Vue 实例、工程里的 particles/sounds 数组都不动，所以不会破坏已打开工程的数据）；
 * 「缺失粒子重导」的显隐走粒子面板 data 的响应式镜像字段，由 syncCommunityEffectAssetSettings() 写入。
 */
function refreshEffectAssetPanels() {
	refreshCommunityPanelVue('particles', 'syncCommunityEffectAssetSettings');
	// updateInterfacePanels() = 所有面板 update()（按 condition 加/去 hidden）+ updateSidebarOrder()
	// （把条件不满足的面板容器从侧栏摘下）；只调 updateSidebarOrder 的话重新开启时容器不会被
	// 摘掉 hidden 类，面板还是看不见。
	if (typeof updateInterfacePanels == 'function') {
		updateInterfacePanels();
	} else if (typeof updateSidebarOrder == 'function') {
		updateSidebarOrder();
	}
}
/**
 * 社区版开关 community_effect_frame_path 的即时生效：关键帧面板「文件路径」输入框的占位提示
 * 走 data 镜像字段 effect_frame_path_on（关闭时按普通文本处理，不显示相对路径写法示例）。
 */
function refreshKeyframePanel() {
	refreshCommunityPanelVue('keyframe', 'syncCommunityEffectFramePathSetting');
}
/**
 * 社区版开关 community_animator_canvas_tools 的即时生效：画布右上角工具条是 template 里的 v-if，
 * 由 data 镜像字段 community_canvas_tools_on 控制（右键菜单项在打开时按 condition 求值，不用刷新）。
 */
function refreshAnimationControllerCanvasTools() {
	refreshCommunityPanelVue('animation_controllers', 'syncCommunityCanvasToolsSetting');
}
/**
 * 社区版开关 community_macro_recorder 的即时生效：两层——① 面板可见性走 Panel('macro').condition，
 * updateInterfacePanels() 会按 condition 加/去 hidden 并把容器从侧栏摘下；② 面板内的宏库区块走
 * MacroRecorder 方法（每次渲染求值），$forceUpdate 一次即可。
 * 面板 Vue 实例与已录制的步骤表都不动，重新开启即恢复显示。
 */
function refreshMacroRecorderPanel() {
	refreshCommunityPanelVue('macro');
	if (typeof updateInterfacePanels == 'function') {
		updateInterfacePanels();
	} else if (typeof updateSidebarOrder == 'function') {
		updateSidebarOrder();
	}
}
/**
 * 社区版开关 community_animator_keybindings 的即时生效：键盘设置窗口的分类列表是按
 * KeybindItem.condition 过滤后渲染的 computed，$forceUpdate 一次即可让条目出现/消失。
 */
function refreshKeybindingsWindow() {
	if (typeof Keybinds == 'undefined' || !Keybinds.dialog || !Keybinds.dialog.content_vue) return;
	// 列表是 computed：先让面板把开关值写进响应式镜像字段，computed 才会重算（$forceUpdate 不会）
	let vue = Keybinds.dialog.content_vue;
	if (typeof vue.syncCommunityKeybindSetting == 'function') vue.syncCommunityKeybindSetting();
	vue.$forceUpdate();
}
function setupSettingsProfiles() {
	if (localStorage.getItem('settings_profiles') != null) {
		let profiles = JSON.parse(localStorage.getItem('settings_profiles'));
		profiles.forEach(profile => {
			let new_profile = new SettingsProfile(profile);
			if (profile.selected) new_profile.select(false);
		})
	}
	// 反馈#146：开关“关不掉”还有第二个来源——设置配置里的覆盖值。master 已为关，但某个
	// 激活配置仍把这两项覆盖为开，而旧界面只显示 master，于是开关看着是关的、行为仍是开的。
	// 升级到 5.3.38 时一次性清掉这两项的全部覆盖并重置为关闭（用户可再手动开启）。
	Blockbench.onUpdateTo('5.3.38', () => {
		for (let profile of SettingsProfile.all) {
			Vue.delete(profile.settings, 'community_keyframe_ctrl_click_interpolation');
			Vue.delete(profile.settings, 'community_keyframe_shift_click_delete');
		}
		settings.community_keyframe_ctrl_click_interpolation.set(false);
		settings.community_keyframe_shift_click_delete.set(false);
	})
	Settings.profile_menu_button = document.getElementById('settings_profiles_header_menu');
	Settings.profile_menu_button.addEventListener('click', event => {
		let list = [
			{
				name: 'generic.none',
				icon: SettingsProfile.selected ? 'far.fa-circle' : 'far.fa-dot-circle',
				click: () => {
					SettingsProfile.unselect();
				}
			},
			'_'
		];
		SettingsProfile.all.forEach(profile => {
			if (profile.condition.type != 'selectable') return;
			list.push({
				name: profile.name,
				icon: profile.selected ? 'far.fa-dot-circle' : 'far.fa-circle',
				color: markerColors[profile.color].standard,
				click: () => {
					profile.select();
				}
			})
		})
		new Menu(list).open(Settings.profile_menu_button);
	});
	Settings.profile_menu_button.setAttribute('title', tl('data.settings_profile'))
	Settings.updateProfileButton();
}
export function updateStreamerModeNotification() {
	$('#start_screen section#streamer_mode').detach()

	if (settings.streamer_mode.value) {
		addStartScreenSection('streamer_mode', {
			graphic: {type: 'icon', icon: 'live_tv'},
			color: 'var(--color-stream)',
			text_color: 'var(--color-light)',
			text: [
				{type: 'h2', text: tl('interface.streamer_mode_on'), click() {
					Settings.openDialog({search_term: tl('settings.streamer_mode')})
				}}
			]
		})
	}
}
setupSettings();
setupSettingsProfiles();

// 反馈#413：启动时把上次导入/保存过的宏文件读回面板，必须等本模块把 community_macro_recorder 与
// community_macro_library 两个开关注册完再做——之前放在 macro_recorder.ts 模块顶层调用，那时
// Settings.get() 还对这两个键返回 undefined，macroLibraryEnabled() 恒假，重启后宏库列表一直是空的。
// 读盘仍由 restoreLibrary() 内部的同一套守卫（两开关同开 + 桌面端 isApp）把关，文件缺失的条目静默跳过。
if (typeof MacroRecorder != 'undefined') MacroRecorder.restoreLibrary();

