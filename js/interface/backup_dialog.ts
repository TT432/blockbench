import { shell } from '../native_apis';
import { listBackups, readBackupProjectName, readBackupPreviewModel } from '../io/backups/files';
import { collectBackupPreviewScene, renderBackupPreviewScene } from '../preview/backup_preview';

let selected_id: string | undefined; // Remember the selection across dialog instances.

export function showBackupDialog() {
	const {entries, backup_directory} = listBackups();

	const preview_enabled = Settings.get('community_backup_preview') === true;
	let preview_token = 0;
	let preview_timer = null;

	let selected = selected_id ? entries.find(entry => entry.id === selected_id) : null;
	let pending_names: typeof entries = [];
	const checked_names = new Set<string>();
	let reading_names = false;
	const dialog = new Dialog({
		id: 'view_backups',
		title: 'action.view_backups',
		width: preview_enabled ? 960 : 720,
		buttons: ['dialog.confirm', 'dialog.view_backups.open_folder', 'dialog.cancel'],
		component: {
			data() {return {
				backups: entries,
				page: 0,
				per_page: 80,
				search_term: '',
				selected,
				preview_enabled,
				preview_status: preview_enabled ? 'idle' : 'hidden',
				preview_layout_style: 'display:flex;gap:12px;align-items:flex-start;',
				preview_list_column_style: 'flex:1 1 0;min-width:0;',
				preview_panel_style: 'flex:0 0 240px;min-width:0;display:flex;flex-direction:column;gap:6px;',
				preview_frame_style: 'position:relative;width:100%;aspect-ratio:1/1;border:1px solid var(--color-border);border-radius:6px;background:var(--color-background);overflow:hidden;box-sizing:border-box;',
				preview_canvas_style: 'display:block;width:100%;height:100%;',
				preview_message_style: 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;text-align:center;font-size:13px;color:var(--color-subtle_text);pointer-events:none;',
				preview_caption_style: 'font-size:12px;color:var(--color-subtle_text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
			}},
			methods: {
				select(backup) {
					selected = this.selected = backup;
					selected_id = backup.id;
					if (this.preview_enabled) this.loadPreview(backup);
				},
				open() {
					dialog.confirm();
				},
				setPage(number) {
					this.page = number;
					this.$refs.backups_list.scrollTop = 0;
					if (number === 0 && this.$refs.pages) this.$refs.pages.scrollLeft = 0;
					this.loadNames();
				},
				async loadNames() {
					// 普通浏览只查当前页，搜索时再查其他页。翻页替换队列，不叠加并发。
					let candidates = this.search_term ? entries : this.viewed_backups;
					pending_names = candidates.filter(entry => !checked_names.has(entry.id)).reverse();
					if (reading_names) return;
					reading_names = true;
					try {
						while (pending_names.length) {
							let batch = pending_names.splice(-8);
							for (let entry of batch) checked_names.add(entry.id);
							let names = await Promise.all(batch.map(entry => readBackupProjectName(entry.path)));
							batch.forEach((entry, i) => {
								if (names[i]) entry.name = names[i];
							});
						}
					} finally {
						reading_names = false;
					}
				},
				loadPreview(backup) {
					const token = ++preview_token;
					if (preview_timer) {
						clearTimeout(preview_timer);
						preview_timer = null;
					}
					this.clearPreviewCanvas();
					if (!backup) {
						this.preview_status = 'idle';
						return;
					}
					this.preview_status = 'loading';
					preview_timer = setTimeout(() => {
						preview_timer = null;
						if (token !== preview_token) return;
						readBackupPreviewModel(backup.path).then(model => {
							if (token !== preview_token) return;
							let scene = null;
							try {
								scene = collectBackupPreviewScene(model);
							} catch (err) {
								console.warn('Failed to build backup preview', err);
							}
							if (!scene || !scene.faces.length) {
								this.preview_status = 'empty';
								return;
							}
							let canvas = this.$refs.preview_canvas;
							if (!canvas) {
								this.preview_status = 'error';
								return;
							}
							try {
								renderBackupPreviewScene(canvas, scene);
								this.preview_status = 'ready';
							} catch (err) {
								console.warn('Failed to render backup preview', err);
								this.clearPreviewCanvas();
								this.preview_status = 'error';
							}
						}).catch(err => {
							if (token !== preview_token) return;
							console.warn('Failed to read backup preview', err);
							this.clearPreviewCanvas();
							this.preview_status = 'error';
						})
					}, 80);
				},
				clearPreviewCanvas() {
					let canvas = this.$refs.preview_canvas;
					if (!canvas || !canvas.width || !canvas.height) return;
					let context = canvas.getContext('2d');
					if (context) context.clearRect(0, 0, canvas.width, canvas.height);
				},
				releasePreview() {
					preview_token++;
					if (preview_timer) {
						clearTimeout(preview_timer);
						preview_timer = null;
					}
					let canvas = this.$refs.preview_canvas;
					if (canvas) {
						let context = canvas.getContext('2d');
						if (context && canvas.width && canvas.height) context.clearRect(0, 0, canvas.width, canvas.height);
						canvas.width = 0;
						canvas.height = 0;
					}
					this.preview_status = 'idle';
				}
			},
			watch: {
				search_term() { this.setPage(0); }
			},
			mounted() {
				this.loadNames();
				if (this.preview_enabled && this.selected) this.loadPreview(this.selected);
			},
			beforeDestroy() {
				pending_names.length = 0;
				this.releasePreview();
			},
			computed: {
				preview_message() {
					if (this.preview_status === 'loading') return tl('dialog.view_backups.preview_loading', undefined, 'Loading preview...');
					if (this.preview_status === 'empty') return tl('dialog.view_backups.preview_empty', undefined, 'No visible geometry');
					if (this.preview_status === 'error') return tl('dialog.view_backups.preview_unavailable', undefined, 'Unable to preview');
					return tl('dialog.view_backups.preview_hint', undefined, 'Select a backup to preview');
				},
				filtered_backups() {
					let term = this.search_term.toLowerCase();
					if (!term) return this.backups;
					return this.backups.filter(backup => {
						return backup.name.toLowerCase().includes(term) || backup.file_name.toLowerCase().includes(term);
					})
				},
				viewed_backups() {
					return this.filtered_backups.slice(this.page * this.per_page, (this.page+1) * this.per_page);
				},
				pages() {
					let pages = [];
					let length = this.filtered_backups.length;
					for (let i = 0; i * this.per_page < length; i++) {
						pages.push(i);
					}
					return pages;
				}
			},
			template: `
				<div>
					<div class="bar">
						<search-bar v-model="search_term"></search-bar>
					</div>
					<div :style="preview_layout_style">
						<div :style="preview_list_column_style">
							<ul id="view_backups_list" class="list" :class="{paginated: pages.length > 1}" ref="backups_list">
								<li v-for="backup in viewed_backups" :key="backup.id" :class="{selected: selected == backup}" @dblclick="open(backup)" @click="select(backup);">
									<span :title="backup.name + ' — ' + backup.id">{{ backup.name }}</span>
									<div class="view_backups_info_field" :title="backup.date_long">{{ backup.date }}</div>
									<div class="view_backups_info_field" :title="backup.date_long">{{ backup.time }}</div>
									<div class="view_backups_info_field">{{ backup.size }}</div>
								</li>
							</ul>
							<ol ref="pages" class="pagination_numbers" v-if="pages.length > 1">
								<li v-for="number in pages" :key="number" :class="{selected: page == number}" @click="setPage(number)">{{ number+1 }}</li>
							</ol>
						</div>
						<div v-if="preview_enabled" :style="preview_panel_style">
							<div :style="preview_frame_style">
								<canvas ref="preview_canvas" width="440" height="440" :style="preview_canvas_style"></canvas>
								<div v-if="preview_status !== 'ready'" :style="preview_message_style">{{ preview_message }}</div>
							</div>
							<div v-if="selected" :style="preview_caption_style" :title="selected.id">{{ selected.name }}</div>
						</div>
					</div>
				</div>
			`
		},
		onButton(button) {
			pending_names.length = 0;
			preview_token++;
			if (dialog.content_vue && typeof dialog.content_vue.releasePreview == 'function') {
				dialog.content_vue.releasePreview();
			}
			if (button == 1) {
				shell.openPath(backup_directory);
			}
		},
		onConfirm() {
			if (!selected) return false;
			Blockbench.read([selected.path], {}, (files) => {
				loadModelFile(files[0]);
			})
			dialog.close();
		}
	}).show();
}
