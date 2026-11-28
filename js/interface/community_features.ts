// 社区版功能手册（反馈#191）：帮助菜单里的「社区版功能」入口。
// 左右布局的说明书：左侧按工作区域聚类 + 关键词搜索，右侧显示某条功能的
// 入口指引、功能说明、与原版 Blockbench 的差异、以及设置里的开关位置。
// 内容数据维护在同目录的 community_features_data.ts。
import { Interface } from "./interface";
import { ScrollMemory, scrollMemoryEnabled } from "./scroll_memory";
import { COMMUNITY_FEATURES, COMMUNITY_FEATURE_AREAS, CommunityFeature, CommunityFeatureArea } from "./community_features_data";
import { settings } from "./settings";

/** 手册里的当前选择（总览 / 某个区域 / 某条功能） */
interface ManualSelection {
	kind: string
	area: string
	id: string
}

/**
 * 反馈#238：记住上次点开的条目。一页里条目很多，重开手册时回到总览很难接着看；
 * 只在内存里（进程生命周期内有效，重启清零），与 ScrollMemory 的滚动记忆配套。
 */
let last_selection: ManualSelection = {kind: 'overview', area: '', id: ''};


const MANUAL_CSS = `
.cf_manual {
	display: flex;
	height: min(64vh, 580px);
	margin-top: 4px;
}
.cf_sidebar {
	width: 232px;
	flex: 0 0 232px;
	display: flex;
	flex-direction: column;
	border-right: 1px solid var(--color-border);
	padding-right: 10px;
	min-height: 0;
}
.cf_search input {
	width: 100%;
	box-sizing: border-box;
}
.cf_tree {
	flex: 1;
	overflow-y: auto;
	margin-top: 8px;
	padding-right: 2px;
	min-height: 0;
}
.cf_tree_wrapper {
	flex: 1;
	display: flex;
	min-height: 0;
}
.cf_overview,
.cf_item {
	padding: 3px 8px;
	border-radius: 4px;
	cursor: pointer;
	line-height: 1.7;
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
}
.cf_overview {
	font-weight: 600;
	margin-bottom: 4px;
}
.cf_item {
	font-size: 13px;
	padding-left: 16px;
	color: var(--color-subtle_text);
}
.cf_overview:hover,
.cf_item:hover {
	background-color: var(--color-button);
}
.cf_overview.selected,
.cf_item.selected {
	background-color: var(--color-selected);
	color: var(--color-text);
}
.cf_area {
	display: flex;
	align-items: baseline;
	gap: 6px;
	margin-top: 10px;
	padding: 2px 8px;
	font-size: 11.5px;
	font-weight: 600;
	letter-spacing: 0.06em;
	color: var(--color-subtle_text);
	cursor: pointer;
	text-transform: none;
}
.cf_area:hover {
	color: var(--color-text);
}
.cf_area.selected {
	color: var(--color-accent);
}
.cf_count {
	font-weight: 400;
	opacity: 0.7;
}
.cf_empty {
	margin: 16px 8px;
	color: var(--color-subtle_text);
}
.cf_content_wrapper {
	flex: 1;
	display: flex;
	min-width: 0;
	min-height: 0;
}
.cf_content {
	flex: 1;
	overflow-y: auto;
	padding: 0 6px 0 14px;
	min-height: 0;
}
.cf_detail h2 {
	margin: 0 0 6px;
	font-size: 17px;
}
.cf_badges {
	display: flex;
	gap: 6px;
	margin-bottom: 12px;
}
.cf_badge {
	font-size: 11px;
	padding: 1px 7px;
	border-radius: 9px;
	background-color: var(--color-button);
	color: var(--color-subtle_text);
}
.cf_badge.cf_kind_new {
	background-color: var(--color-accent);
	color: var(--color-accent_text);
}
.cf_section_title {
	margin: 14px 0 3px;
	font-size: 12px;
	font-weight: 600;
	letter-spacing: 0.04em;
	color: var(--color-accent);
}
.cf_content p {
	margin: 0;
	line-height: 1.65;
}
/* 反馈#334：条目说明改成逐条列表后按换行显示（区域列表里的摘要仍是单段，不受影响） */
.cf_content p.cf_summary {
	white-space: pre-line;
}
.cf_entry {
	font-family: var(--font-code, monospace);
	font-size: 12.5px;
}
.cf_muted {
	color: var(--color-subtle_text);
}
/* 数据里写的设置 id 找不到对应设置项时的标记（拼写错误/设置已删除，见 resolveToggleDisplay） */
.cf_missing_note {
	margin-left: 4px;
	font-family: var(--font-code, monospace);
	font-size: 11.5px;
	color: #e08a3c;
}
.cf_area_body h3 {
	margin: 0 0 10px;
	font-size: 16px;
}
.cf_area_row {
	padding: 8px 10px;
	margin-bottom: 6px;
	border-radius: 5px;
	border: 1px solid var(--color-border);
	cursor: pointer;
}
.cf_area_row:hover {
	border-color: var(--color-accent);
}
.cf_area_row_title {
	display: flex;
	align-items: center;
	gap: 8px;
	font-weight: 600;
	margin-bottom: 2px;
}
.cf_area_row p {
	color: var(--color-subtle_text);
	font-size: 12.5px;
}
.cf_legend {
	margin: 10px 0 0;
	color: var(--color-subtle_text);
	font-size: 12.5px;
	line-height: 1.7;
}
`;

function ensureManualCSS() {
	if (document.getElementById('community_features_css')) return;
	document.head.append(Interface.createElement('style', {id: 'community_features_css'}, MANUAL_CSS));
}

/* 手册「设置开关」一栏的兼容解析。
 * 本轮给功能补开关时，数据里统一写的是裸设置 id（community_xxx，见 community_features_data.ts），
 * 直接显示会把机器标识摆到用户面前；这里统一在渲染层解析，不动数据：
 * - 值是已注册的设置 id（settings[value] 存在）→「设置 → 社区版功能 → <设置项名称>」（名称取 settings[id].name，已本地化）；
 * - 值是 id 形状但设置不存在（拼写错误/已删除）→ 回退显示原值 + 控制台 warn（同一个 id 只 warn 一次），让问题暴露而不是静默展示 id；
 * - 其余取值（既有的自然语言路径文本，含中文/空格/箭头）原样显示。 */
const TOGGLE_ID_PATTERN = /^[a-z0-9_]+$/i;
const MISSING_TOGGLE_WARNED = new Set<string>();
interface ToggleDisplay {
	/** none = 无开关；setting = 命中已注册设置项；missing = id 形状但设置不存在；text = 数据里本来就是自然语言文本 */
	state: 'none' | 'setting' | 'missing' | 'text'
	text: string
}
function resolveToggleDisplay(feature: CommunityFeature): ToggleDisplay {
	let value = (feature.toggle ?? '').trim();
	if (!value) return {state: 'none', text: ''};
	if (TOGGLE_ID_PATTERN.test(value)) {
		let setting = settings[value];
		if (setting) {
			return {
				state: 'setting',
				text: `${tl('dialog.settings.settings')} → ${tl('settings.category.community')} → ${setting.name}`,
			};
		}
		if (!MISSING_TOGGLE_WARNED.has(value)) {
			MISSING_TOGGLE_WARNED.add(value);
			console.warn(`[community_features] 手册条目「${feature.name}」的 toggle 指向的设置 id「${value}」不存在（拼写错误或设置已删除），已回退显示原值。`);
		}
		return {state: 'missing', text: value};
	}
	return {state: 'text', text: value};
}

BARS.defineActions(() => {
	new Action('community_features', {
		icon: 'menu_book',
		category: 'blockbench',
		// 社区版开关 community_help_menu_entry 默认关闭：帮助菜单里的社区版入口（含本手册）随之隐藏
		condition: () => Settings.get('community_help_menu_entry'),
		click() {
			// 首行守卫：condition 之外（命令面板/插件调用等旁路）直接调用也不生效
			if (!Settings.get('community_help_menu_entry')) return;
			ensureManualCSS();
			let features = COMMUNITY_FEATURES;
			new Dialog({
				id: 'community_features',
				title: 'menu.help.community_features',
				width: 820,
				buttons: ['dialog.close'],
				component: {
					data() {
						return {
							query: '',
							// 社区版开关 community_scroll_memory：关闭时不恢复上次点开的条目
							selection: (scrollMemoryEnabled()
								? {...last_selection}
								: {kind: 'overview', area: '', id: ''}) as {kind: string, area: string, id: string},
						}
					},
					computed: {
						groups(): {area: CommunityFeatureArea, features: CommunityFeature[]}[] {
							let query = this.query.trim().toLowerCase();
							let groups: {area: CommunityFeatureArea, features: CommunityFeature[]}[] = [];
							for (let area of COMMUNITY_FEATURE_AREAS) {
								let list = features.filter(feature => {
									if (feature.area != area) return false;
									if (!query) return true;
									return [feature.name, feature.area, feature.entry, feature.summary, feature.compare, feature.toggle]
										.filter(text => !!text).join(' ').toLowerCase().includes(query);
								});
								if (list.length) groups.push({area, features: list});
							}
							return groups;
						},
						current_feature(): CommunityFeature | undefined {
							return features.find(feature => feature.id == this.selection.id);
						},
						current_area(): {area: CommunityFeatureArea, features: CommunityFeature[]} | undefined {
							return this.groups.find(group => group.area == this.selection.area);
						},
						/** 「设置开关」一栏的显示内容：裸设置 id 解析成「设置 → 社区版功能 → 名称」 */
						current_toggle(): ToggleDisplay {
							return this.current_feature ? resolveToggleDisplay(this.current_feature) : {state: 'none', text: ''};
						},
						total_count(): number {
							return features.length;
						},
					},
					created() {
						// 反馈#235：按「当前选择」记忆详情列的滚动位置，只存在内存里
						this.scroll_memory = new ScrollMemory({
							getKey: () => `community_features/${this.selection.kind}/${this.selection.area}/${this.selection.id}`,
							getContainer: () => this.$refs.content ?? null,
							getLabel: () => tl('dialog.settings.scroll_to_top'),
							isFiltered: () => !!this.query.trim(),
						});
						// 反馈#235：左侧功能树（83 条的长列表）单独记忆；它不随选择重建，只需恢复
						this.tree_memory = new ScrollMemory({
							getKey: () => 'community_features/tree',
							getContainer: () => this.$refs.tree ?? null,
							getLabel: () => tl('dialog.settings.scroll_to_top'),
							isFiltered: () => !!this.query.trim(),
						});
					},
					mounted() {
						this.scroll_memory.attach(this.$refs.scroll_area ?? null);
						this.scroll_memory.restore();
						this.tree_memory.attach(this.$refs.sidebar ?? null);
						this.tree_memory.restore();
					},
					watch: {
						query() {
							// 反馈#235：过滤会重建详情内容与功能树，此时回到顶部，不用陈旧位置
							this.$nextTick(() => {
								this.scroll_memory.restore();
								this.tree_memory.restore();
							});
						}
					},
					methods: {
						applySelection(selection: {kind: string, area: string, id: string}) {
							// 反馈#235：切走前记下当前选择的滚动位置，切完恢复目标选择的位置
							this.scroll_memory.save();
							// 反馈#238：同时记住这次点开的条目，下次打开手册直接回到这里
							// 社区版开关 community_scroll_memory 关闭时不记「上次的条目」（重开回到总览）
							if (scrollMemoryEnabled()) last_selection = {...selection};
							this.selection = selection;
							this.$nextTick(() => this.scroll_memory.restore());
						},
						selectOverview() {
							this.applySelection({kind: 'overview', area: '', id: ''});
						},
						selectArea(area: CommunityFeatureArea) {
							this.applySelection({kind: 'area', area, id: ''});
						},
						selectFeature(feature: CommunityFeature) {
							this.applySelection({kind: 'feature', area: feature.area, id: feature.id});
						},
					},
					template: `
						<div class="cf_manual">
							<div class="cf_sidebar">
								<div class="cf_search">
									<input type="text" class="dark_bordered" placeholder="${ tl('community_features.search') }" v-model="query">
								</div>
								<div class="cf_tree_wrapper" ref="sidebar">
								<div class="cf_tree" ref="tree">
									<div class="cf_overview" :class="{selected: selection.kind == 'overview'}" @click="selectOverview()">
										${ tl('community_features.overview') }
									</div>
									<template v-for="group in groups">
										<div class="cf_area" :class="{selected: selection.kind == 'area' && selection.area == group.area}" @click="selectArea(group.area)">
											{{ group.area }}<span class="cf_count">{{ group.features.length }}</span>
										</div>
										<div
											class="cf_item"
											v-for="feature in group.features"
											:class="{selected: selection.kind == 'feature' && selection.id == feature.id}"
											:title="feature.name"
											@click="selectFeature(feature)"
										>{{ feature.name }}</div>
									</template>
									<div class="cf_empty" v-if="!groups.length">${ tl('community_features.no_match') }</div>
								</div>
								</div>
							</div>
							<div class="cf_content_wrapper" ref="scroll_area">
							<div class="cf_content" ref="content">
								<div class="cf_detail" v-if="selection.kind == 'overview'">
									<h2>${ tl('community_features.overview') }</h2>
									<div class="cf_badges">
										<span class="cf_badge">${ tl('community_features.total') }：{{ total_count }}</span>
									</div>
									<p>${ tl('community_features.overview.desc') }</p>
									<p class="cf_legend">
										${ tl('community_features.overview.legend') }
									</p>
								</div>
								<div class="cf_area_body" v-else-if="selection.kind == 'area' && current_area">
									<h3>{{ current_area.area }}</h3>
									<div class="cf_area_row" v-for="feature in current_area.features" @click="selectFeature(feature)">
										<div class="cf_area_row_title">
											{{ feature.name }}
											<span class="cf_badge" :class="{'cf_kind_new': feature.kind == '新增'}">{{ feature.kind }}</span>
										</div>
										<p>{{ feature.summary }}</p>
									</div>
								</div>
								<div class="cf_detail" v-else-if="selection.kind == 'feature' && current_feature">
									<h2>{{ current_feature.name }}</h2>
									<div class="cf_badges">
										<span class="cf_badge">{{ current_feature.area }}</span>
										<span class="cf_badge" :class="{'cf_kind_new': current_feature.kind == '新增'}">{{ current_feature.kind }}</span>
									</div>
									<h4 class="cf_section_title">${ tl('community_features.entry') }</h4>
									<p class="cf_entry">{{ current_feature.entry }}</p>
									<h4 class="cf_section_title">${ tl('community_features.summary') }</h4>
									<p class="cf_summary">{{ current_feature.summary }}</p>
									<template v-if="current_feature.compare">
										<h4 class="cf_section_title">${ tl('community_features.compare') }</h4>
										<p>{{ current_feature.compare }}</p>
									</template>
									<h4 class="cf_section_title">${ tl('community_features.toggle') }</h4>
									<p v-if="current_toggle.state == 'none'" class="cf_muted">${ tl('community_features.toggle.none.desc') }</p>
									<p v-else class="cf_entry cf_toggle">{{ current_toggle.text }}<span v-if="current_toggle.state == 'missing'" class="cf_missing_note">${ tl('community_features.toggle.missing') }</span></p>
								</div>
							</div>
							</div>
						</div>
					`
				}
			}).show();
		}
	});
});
