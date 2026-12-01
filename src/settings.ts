import { App, PluginSettingTab, Setting } from "obsidian";
import type RedmineGanttPlugin from "./main";

export type GanttScale = "day" | "week" | "month";

export type FilterType = "parent" | "query";

/**
 * ガントビューのツールバーで切り替える表示条件。
 * 負荷対策として、プロジェクト全体の取得は提供しない。
 */
export interface GanttFilter {
	name: string;
	type: FilterType;
	/**
	 * parent: 親チケットのID(その配下ツリー全体を再帰的に取得して表示)
	 * query: 保存クエリのID。プロジェクトスコープのクエリは「プロジェクト識別子:クエリID」
	 */
	value: string;
}

export type ViewMode = "gantt" | "table" | "register";

/** 担当者の固定色。フィルタや絞り込みの選択にかかわらず常にこの色で表示する */
export interface AssigneeColor {
	/** Redmine上の表示名と完全一致させる */
	name: string;
	/** "#rrggbb" */
	color: string;
}

export type PlanStatus = "todo" | "doing" | "done";

/** 予定の種別。全体=プロジェクト全体の予定、個人=休暇など個人の予定 */
export type PlanKind = "team" | "personal";

/**
 * 予定のグループ。全体予定では系統(リリース・ICGなど)、個人予定では担当者を表す。
 * バーの色はグループ単位で持ち、ガントでは1グループ=1行(重なる場合のみ行を増やす)で表示する。
 */
export interface PlanGroup {
	id: string;
	/** 全体予定は系統名、個人予定は担当者名 */
	name: string;
	/** "#rrggbb" */
	color: string;
	kind: PlanKind;
	/** ガントで非表示(凡例クリックで切替)。編集モーダルには表示する */
	hidden?: boolean;
}

/**
 * 予定の項目。Redmineとは独立してプラグイン内(data.json)に保存し、
 * ガントチャートの最上段(全体予定/個人予定の行)に表示する。
 */
export interface PlanItem {
	id: string;
	name: string;
	/** "YYYY-MM-DD"。未定は空文字 */
	start: string;
	/** "YYYY-MM-DD"。未定は空文字 */
	end: string;
	/** @deprecated 旧バージョンのステータス。表示には使わない(読み捨て互換用) */
	status?: PlanStatus;
	/** 任意の上書き色 "#rrggbb"。空文字・未設定はグループの色 */
	color?: string;
	/** @deprecated グループ導入前の種別。読み込み時にグループへ振り分けたあとは参照しない */
	kind?: PlanKind;
	/** @deprecated グループ導入前の担当者名。読み込み時に個人予定のグループへ変換する */
	owner?: string;
	/** 所属グループのID。未設定・不明なIDは読み込み時に「未分類」グループへ振り分ける */
	groupId?: string;
}

export interface RedmineGanttSettings {
	baseUrl: string;
	apiKey: string;
	defaultScale: GanttScale;
	filters: GanttFilter[];
	/** 選択中フィルタの name。空文字は未選択 */
	activeFilter: string;
	viewMode: ViewMode;
	/** 予定のグループ。配列順がガント・モーダルでの並び順 */
	planGroups: PlanGroup[];
	planItems: PlanItem[];
	assigneeColors: AssigneeColor[];
	/** テーブルの文字サイズ(px)。行の高さも連動する */
	tableFontSize: number;
	/** 右クリックメニューからObsidian内のRedmineビューで開けるようにする */
	openIssueInWebView: boolean;
	/** チケットテンプレート(ノート)を置くVault内のフォルダ */
	templateFolder: string;
	/** テンプレートからの起票結果(成功・失敗)を記録するノートのフォルダ。空なら記録しない */
	templateArchiveFolder: string;
	/** テンプレートごとの前回入力値(ノートのパス → 変数名 → 値)。次回の初期値に使う */
	templateLastValues: Record<string, Record<string, string>>;
}

export const DEFAULT_SETTINGS: RedmineGanttSettings = {
	baseUrl: "",
	apiKey: "",
	defaultScale: "week",
	filters: [],
	activeFilter: "",
	viewMode: "gantt",
	planGroups: [],
	planItems: [],
	assigneeColors: [],
	tableFontSize: 11,
	openIssueInWebView: true,
	templateFolder: "Redmine/テンプレート",
	templateArchiveFolder: "Redmine/Archive",
	templateLastValues: {},
};

export class RedmineGanttSettingTab extends PluginSettingTab {
	plugin: RedmineGanttPlugin;

	constructor(app: App, plugin: RedmineGanttPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Redmine URL")
			.setDesc("例: https://redmine.example.local")
			.addText((text) =>
				text
					.setPlaceholder("https://redmine.example.local")
					.setValue(this.plugin.settings.baseUrl)
					.onChange(async (value) => {
						this.plugin.settings.baseUrl = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("APIキー")
			.setDesc(
				"Redmineの「個人設定」ページで確認できるAPIアクセスキー。" +
					"注意: キーはVault内の data.json に平文で保存されます。Vaultを同期している場合はキーも同期されます。"
			)
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setPlaceholder("API access key")
					.setValue(this.plugin.settings.apiKey)
					.onChange(async (value) => {
						this.plugin.settings.apiKey = value.trim();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("既定のスケール")
			.setDesc("ガントチャートを開いたときの時間軸スケール。")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("day", "日")
					.addOption("week", "週")
					.addOption("month", "月")
					.setValue(this.plugin.settings.defaultScale)
					.onChange(async (value) => {
						this.plugin.settings.defaultScale = value as GanttScale;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("文字サイズ")
			.setDesc("テーブルとガントの一覧部分に適用(px単位)。行の高さ・バッジ類も連動して縮小/拡大します(既定: 11)。")
			.addSlider((slider) =>
				slider
					.setLimits(8, 16, 1)
					.setValue(this.plugin.settings.tableFontSize)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.tableFontSize = value;
						await this.plugin.saveSettings();
						this.plugin.refreshGanttViews();
					})
			)
			.addExtraButton((button) =>
				button
					.setIcon("rotate-ccw")
					.setTooltip("既定値(11px)に戻す")
					.onClick(async () => {
						this.plugin.settings.tableFontSize = 11;
						await this.plugin.saveSettings();
						this.plugin.refreshGanttViews();
						this.display();
					})
			);

		new Setting(containerEl)
			.setName("Redmineビューで開く")
			.setDesc(
				"テーブルの右クリックメニューに「Redmineを右側で開く」を追加し、" +
					"Obsidian内の分割ペインでRedmine本体を表示します(デスクトップ版のみ)。" +
					"オフにするとメニュー項目は表示されません。"
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.openIssueInWebView)
					.onChange(async (value) => {
						this.plugin.settings.openIssueInWebView = value;
						await this.plugin.saveSettings();
						this.plugin.refreshGanttViews();
					})
			);

		new Setting(containerEl)
			.setName("チケットテンプレートのフォルダ")
			.setDesc(
				"このフォルダ内のノートを、コマンド「テンプレートからチケットを起票」のテンプレートとして使います。" +
					"コマンド「チケットテンプレートのサンプルを作成」で書き方の見本を作れます。"
			)
			.addText((text) =>
				text
					.setPlaceholder("Redmine/テンプレート")
					.setValue(this.plugin.settings.templateFolder)
					.onChange(async (value) => {
						this.plugin.settings.templateFolder = value.trim().replace(/^\/+|\/+$/g, "");
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("起票結果の記録フォルダ")
			.setDesc(
				"テンプレートから起票するたびに、成功・失敗の結果(入力値・登録内容・エラー)をこのフォルダにノートとして残します。" +
					"空欄にすると記録しません。テンプレートのフォルダの外を指定してください。"
			)
			.addText((text) =>
				text
					.setPlaceholder("Redmine/Archive")
					.setValue(this.plugin.settings.templateArchiveFolder)
					.onChange(async (value) => {
						this.plugin.settings.templateArchiveFolder = value.trim().replace(/^\/+|\/+$/g, "");
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("表示フィルタ")
			.setHeading()
			.setDesc(
				"ガントビューで表示するチケットの取得条件。負荷を抑えるため、いずれかのフィルタの指定が必須です。" +
					"「親チケット配下」は指定チケットの配下ツリー全体を再帰的に取得します。" +
					"「保存クエリ」の値はクエリID(Redmineのチケット一覧URLの query_id= の数値)。" +
					"プロジェクトスコープのクエリは「プロジェクト識別子:クエリID」の形式で指定します。"
			);

		this.plugin.settings.filters.forEach((filter, index) => {
			const setting = new Setting(containerEl);
			setting
				.addText((text) =>
					text
						.setPlaceholder("表示名")
						.setValue(filter.name)
						.onChange(async (value) => {
							filter.name = value.trim();
							await this.plugin.saveSettings();
						})
				)
				.addDropdown((dropdown) =>
					dropdown
						.addOption("parent", "親チケット配下")
						.addOption("query", "保存クエリ")
						.setValue(filter.type)
						.onChange(async (value) => {
							filter.type = value as FilterType;
							await this.plugin.saveSettings();
						})
				)
				.addText((text) =>
					text
						.setPlaceholder("チケットID / クエリID")
						.setValue(filter.value)
						.onChange(async (value) => {
							filter.value = value.trim();
							await this.plugin.saveSettings();
						})
				)
				.addExtraButton((button) =>
					button
						.setIcon("trash")
						.setTooltip("削除")
						.onClick(async () => {
							this.plugin.settings.filters.splice(index, 1);
							await this.plugin.saveSettings();
							this.display();
						})
				);
		});

		new Setting(containerEl).addButton((button) =>
			button.setButtonText("フィルタを追加").onClick(async () => {
				this.plugin.settings.filters.push({
					name: "",
					type: "parent",
					value: "",
				});
				await this.plugin.saveSettings();
				this.display();
			})
		);

		new Setting(containerEl)
			.setName("担当者の色分け")
			.setHeading()
			.setDesc(
				"登録した担当者は、表示フィルタや担当者絞り込みの選択にかかわらず常にこの色で表示されます" +
					"(ガントのバー・テーブルの担当者チップ)。名前はRedmine上の表示名と完全一致で指定してください。"
			);

		this.plugin.settings.assigneeColors.forEach((entry) => {
			new Setting(containerEl)
				.addText((text) =>
					text
						.setPlaceholder("担当者名(Redmineの表示名)")
						.setValue(entry.name)
						.onChange(async (value) => {
							entry.name = value.trim();
							await this.plugin.saveSettings();
						})
				)
				.addColorPicker((picker) =>
					picker.setValue(entry.color).onChange(async (value) => {
						entry.color = value;
						await this.plugin.saveSettings();
					})
				)
				.addExtraButton((button) =>
					button
						.setIcon("trash")
						.setTooltip("削除")
						.onClick(async () => {
							this.plugin.settings.assigneeColors.remove(entry);
							await this.plugin.saveSettings();
							this.display();
						})
				);
		});

		new Setting(containerEl).addButton((button) =>
			button.setButtonText("担当者を追加").onClick(async () => {
				this.plugin.settings.assigneeColors.push({ name: "", color: "#3f7fd9" });
				await this.plugin.saveSettings();
				this.display();
			})
		);

	}
}
