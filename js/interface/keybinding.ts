import { isMac, updateKeybindConflicts } from './keyboard';
import { ScrollMemory } from './scroll_memory';
import { BARS } from './toolbars';


BARS.defineActions(() => {
	
	new Action('keybindings_window', {
		name: tl('dialog.settings.keybinds') + '...',
		icon: 'keyboard',
		category: 'blockbench',
		click: function () {
			Keybinds.dialog.show();
			let input = document.querySelector('dialog#keybindings .search_bar > input') as HTMLInputElement;
			input.focus();
		}
	})
	new Action('load_keymap', {
		icon: 'format_list_bulleted',
		category: 'blockbench',
		work_in_dialog: true,
		click(e) {
			new Menu(this.children).open(e.target as HTMLElement);
		},
		children: [
			'import_keymap',
			'_',
			{icon: 'keyboard', id: 'default', description: 'action.load_keymap.default.desc', name: 'action.load_keymap.default', click() {Keybinds.loadKeymap('default')}},
			{icon: 'keyboard', id: 'mouse', description: 'action.load_keymap.mouse.desc', name: 'action.load_keymap.mouse', click() {Keybinds.loadKeymap('mouse')}},
			{icon: 'keyboard', id: 'blender', description: 'action.load_keymap.blender.desc', name: 'Blender', click() {Keybinds.loadKeymap('blender')}},
			{icon: 'keyboard', id: 'cinema4d', description: 'action.load_keymap.cinema4d.desc', name: 'Cinema 4D', click() {Keybinds.loadKeymap('cinema4d')}},
			{icon: 'keyboard', id: 'maya', description: 'action.load_keymap.maya.desc', name: 'Maya', click() {Keybinds.loadKeymap('maya')}}
		]
	})
	new Action('import_keymap', {
		icon: 'folder',
		category: 'blockbench',
		work_in_dialog: true,
		click() {
			Blockbench.import({
				resource_id: 'config',
				extensions: ['bbkeymap'],
				type: 'Blockbench Keymap'
			}, function(files) {
				let {keys} = JSON.parse(files[0].content as string);

				Keybinds.actions.forEach(keybind_item => {
					if (keys[keybind_item.id] === null) {
						keybind_item.keybind.clear();
					} else {
						keybind_item.keybind.set(keys[keybind_item.id]).save(false);
					}
					if (keybind_item.sub_keybinds) {
						for (let key in keybind_item.sub_keybinds) {
							let value = keys[keybind_item.id + '.' + key];
							if (!value) continue;
							keybind_item.sub_keybinds[key].keybind.set(value).save(false);
						}
					}
				})
				Keybinds.save();
				TickUpdates.keybind_conflicts = true;
			})
		}
	})
	new Action('export_keymap', {
		icon: 'keyboard_hide',
		category: 'blockbench',
		work_in_dialog: true,
		click() {
			let keys = {};

			Keybinds.actions.forEach(item => {
				if (Keybinds.stored[item.id]) {
					if (Keybinds.stored[item.id].key == -1) {
						keys[item.id] = null;
					} else {
						keys[item.id] = new oneLiner(Keybinds.stored[item.id])
					}
				}
				if (item.sub_keybinds) {
					for (let key in item.sub_keybinds) {
						let full_key = item.id + '.' + key;
						if (!Keybinds.stored[full_key]) continue;
						if (Keybinds.stored[full_key].key == -1) {
							keys[full_key] = null;
						} else {
							keys[full_key] = new oneLiner(Keybinds.stored[full_key])
						}
					}
				}
			})
			Blockbench.export({
				resource_id: 'config',
				type: 'Blockbench Keymap',
				extensions: ['bbkeymap'],
				content: compileJSON({keys})
			})
		}
	})
})

onVueSetup(function() {

	let sidebar_pages = {};
	for (let key in Keybinds.structure) {
		sidebar_pages[key] = Keybinds.structure[key].name;
	}

	Keybinds.dialog = new Dialog({
		id: 'keybindings',
		title: 'dialog.settings.keybinds',
		singleButton: true,
		width: 800,
		title_menu: new Menu([
			'settings_window',
			'keybindings_window',
			'theme_window',
			'about_window',
		]),
		sidebar: {
			pages: sidebar_pages,
			page: 'navigate',
			actions: [
				'load_keymap',
				'export_keymap',
			],
			onPageSwitch(page) {
				// 反馈#235：切换分页前记下当前位置，切完再恢复目标分页的位置
				Keybinds.dialog.content_vue.scroll_memory.save();
				Keybinds.dialog.content_vue.open_category = page;
				Keybinds.dialog.content_vue.search_term = '';
				Keybinds.dialog.content_vue.$nextTick(() => Keybinds.dialog.content_vue.scroll_memory.restore());
			}
		},
		component: {
			data() {
				return {
				structure: Keybinds.structure,
				open_category: 'navigate',
				search_term: '',
				// 社区版开关 community_animator_keybindings 的响应式镜像字段：Settings.get() 不是
				// Vue 响应式依赖，computed 直接读它不会随开关重算，所以由 syncCommunityKeybindSetting()
				// 把开关值写进这里，list 读它来建立依赖（见 isListed / list 的注释）。
				community_keybindings_on: false,
				modifier_options: {
					'': '-',
					always: tl('modifier_actions.always'),
					ctrl: tl(Blockbench.platform == 'darwin' ? 'keys.meta' : 'keys.ctrl'),
					shift: tl('keys.shift'),
					alt: tl(isMac ? 'keys.option' : 'keys.alt'),
					unless_ctrl: tl('modifier_actions.unless', tl(Blockbench.platform == 'darwin' ? 'keys.meta' : 'keys.ctrl')),
					unless_shift: tl('modifier_actions.unless', tl('keys.shift')),
					unless_alt: tl('modifier_actions.unless', tl(isMac ? 'keys.option' : 'keys.alt')),
				} 
			}},
			created() {
				// 社区版开关 community_animator_keybindings：把开关值同步进响应式镜像字段
				this.syncCommunityKeybindSetting();
				// 反馈#235：按「快捷键页 + 当前分页」记忆滚动位置，只存在内存里
				this.scroll_memory = new ScrollMemory({
					getKey: () => `keybinds/${this.open_category}`,
					getContainer: () => this.$refs.keybind_list ?? null,
					getLabel: () => tl('dialog.settings.scroll_to_top'),
					isFiltered: () => !!this.search_term,
				});
			},
			mounted() {
				this.scroll_memory.attach(this.$refs.scroll_area ?? null);
			},
			watch: {
				search_term() {
					// 反馈#235：搜索会重建列表，不能用旧位置强行恢复（未搜索时恢复该分页的位置）
					this.$nextTick(() => this.scroll_memory.restore());
				}
			},
			methods: {
				/** 社区版开关 community_animator_keybindings → 响应式镜像字段（由 setup_settings.js 的 onChange 调用） */
				syncCommunityKeybindSetting() {
					this.community_keybindings_on = typeof Settings != 'undefined' && !!Settings.get('community_animator_keybindings');
				},
				/**
				 * 社区版开关 community_animator_keybindings 等：KeybindItem 可以带 condition，
				 * 条件不满足时不在列表里出现（Action 的行为不变——它们的 condition 随模式变化，
				 * 照旧全部列出，用户才能给当前不可用的动作预先录键）。
				 * Mode 也继承 KeybindItem 且带 condition（例如 display / pose 在非对应格式下为假），
				 * 但模式键位必须始终可改，否则用户切不到那个模式就再也改不了键——这里按
				 * Modes.options 把模式排除在过滤之外，保持上游行为。
				 */
				isListed(item: KeybindItem | Action): boolean {
					if (item.type != 'keybind_item' || item.condition == undefined) return true;
					if (typeof Modes != 'undefined' && (Modes as any).options?.[item.id] === item) return true;
					return !!Condition(item.condition);
				},
				record(item: KeybindItem | Action, sub_id?: string) {
					if (sub_id && "sub_keybinds" in item) {
						item.sub_keybinds[sub_id].keybind.record();

					} else {
						if (!item.keybind) item.keybind = new Keybind();
						item.keybind.record();
					}
				},
				reset(item: KeybindItem | Action, sub_id?: string) {
					if (sub_id && "sub_keybinds" in item) {
						let sub_keybind = item.sub_keybinds[sub_id];
						if (sub_keybind.default_keybind) {
							sub_keybind.keybind.set(sub_keybind.default_keybind);
						} else {
							sub_keybind.keybind.clear();
						}
						sub_keybind.keybind.save(true);

					} else if (item.keybind) {
						if (item.default_keybind) {
							item.keybind.set(item.default_keybind);
						} else {
							item.keybind.clear();
						}
						item.keybind.save(true);
					}
				},
				clear(item: KeybindItem | Action, sub_id?: string) {
					if (sub_id && "sub_keybinds" in item) {
						item.sub_keybinds[sub_id].keybind.clear().save(true);

					} else if (item.keybind) {
						item.keybind.clear().save(true)
					}
				},
				toggleCategory(category) {
					if (!category.open) {
						for (let ct in Keybinds.structure) {
							Keybinds.structure[ct].open = false
						}
						
					}
					category.open = !category.open
				},
				hasSubKeybinds(item: KeybindItem) {
					return "sub_keybinds" in item && typeof item.sub_keybinds === 'object' && Object.keys(item.sub_keybinds).length > 0;
				},
				hasVariationConflict(keybind, variation_key?: string) {
					return keybind[keybind.variations[variation_key]];
				},
				getVariationText(action, variation?: string) {
					return tl(action.variations?.[variation]?.name, null, action.variations?.[variation]?.name ?? variation);
				},
				getVariationDescription(action: Action, variation?: string) {
					return action.variations?.[variation]?.description ? tl(action.variations[variation].description, null, '') : '';
				},
			},
			computed: {
				list() {
					// 显式读一次镜像字段建立依赖：社区版开关值改写这里之后 computed 才会重算
					//（$forceUpdate 只重渲染，不会让缓存的 computed 失效）
					void this.community_keybindings_on;
					if (this.search_term) {
						let keywords = this.search_term.toLowerCase().replace(/_/g, ' ').split(' ');
						let actions = [];

						for (let action of Keybinds.actions) {
						
							let missmatch = false;
							for (let word of keywords) {
								if (
									!missmatch &&
									!action.name.toLowerCase().includes(word) &&
									!action.id.toLowerCase().includes(word) &&
									!action.keybind.label.toLowerCase().includes(word) 
								) {
									missmatch = true;
								}
								if (missmatch && action.sub_keybinds) {
									for (let key in action.sub_keybinds) {
										if (action.sub_keybinds[key].name.toLowerCase().includes(word)) {
											missmatch = false;
										}
									}
								}
								if (missmatch) break;
							}
							if (!missmatch && this.isListed(action)) {
								actions.push(action)
							}
						}
						return actions;
					} else {
						return (this.structure[this.open_category].actions as (Action | KeybindItem)[])
							.filter(action => this.isListed(action));
					}
				},
				title() {
					if (this.search_term) {
						return tl('dialog.settings.search_results');
					} else {
						return this.structure[this.open_category].name;
					}
				}
			},
			template: `
				<div>
					<h2 class="i_b">{{ title }}</h2>

					<search-bar id="settings_search_bar" v-model="search_term"></search-bar>

					<div class="scroll_top_area" ref="scroll_area">
					<ul id="keybindlist" ref="keybind_list">
						<li v-for="action in list">
							<div class="keybind_line">
								<div :title="action.description"><span>{{action.name}}</span><span class="keybind_guide_line" /></div>
								<div class="keybindslot" :class="{conflict: action.keybind && action.keybind.conflict}" @click.stop="record(action)" v-html="action.keybind ? action.keybind.getText(true) : ''"></div>

								<div class="tool" v-on:click="reset(action)" title="${tl('keybindings.reset')}"><i class="material-icons">replay</i></div>
								<div class="tool" v-on:click="clear(action)" title="${tl('keybindings.clear')}"><i class="material-icons">clear</i></div>
							</div>

							<ul class="keybind_item_variations" v-if="action.keybind.variations">
								<li v-for="(value, option_key) in action.keybind.variations">
									<label :title="getVariationDescription(action, option_key)">{{ getVariationText(action, option_key) }}</label>
									<select-input v-model="action.keybind.variations[option_key]" @input="action.keybind.save(true)" :options="modifier_options" />
									<i v-if="hasVariationConflict(action.keybind, option_key)" class="material-icons icon keybind_variation_conflict" title="${tl('keybindings.variation_conflict')}">warning</i>
								</li>
							</ul>

							<ul class="keybind_item_sub_keybinds" v-if="hasSubKeybinds(action)">
								<li v-for="(sub_keybind, sub_id) in action.sub_keybinds" class="keybind_line keybind_line__sub" :key="sub_id">
									<div><span>{{ sub_keybind.name }}</span><span class="keybind_guide_line" /></div>
									<div class="keybindslot"
										:class="{conflict: sub_keybind.keybind && sub_keybind.keybind.conflict}"
										@click.stop="record(action, sub_id)"
										v-html="sub_keybind.keybind ? sub_keybind.keybind.getText(true) : ''"
									></div>
		
									<div class="tool" v-on:click="reset(action, sub_id)" title="${tl('keybindings.reset')}"><i class="material-icons">replay</i></div>
									<div class="tool" v-on:click="clear(action, sub_id)" title="${tl('keybindings.clear')}"><i class="material-icons">clear</i></div>
								</li>
							</ul>
						</li>
					</ul>
					</div>
				</div>`
		},
		onButton() {
			Keybinds.save();
		},
		onOpen() {
			updateKeybindConflicts();
			// 反馈#235：重新打开对话框时回到上次离开的位置
			Keybinds.dialog.content_vue.scroll_memory.restore();
		}
	})
})

declare global {
	interface BarItemRegistry {
		keybindings_window: Action
		load_keymap: Action
		import_keymap: Action
		export_keymap: Action
	}
}
