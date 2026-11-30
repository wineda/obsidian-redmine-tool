import { Notice, Plugin, TFile, WorkspaceLeaf, normalizePath } from "obsidian";
import {
	DEFAULT_SETTINGS,
	RedmineGanttSettings,
	RedmineGanttSettingTab,
} from "./settings";
import { GanttView, VIEW_TYPE_REDMINE_GANTT } from "./gantt/GanttView";
import { PlanModal } from "./plan/PlanModal";
import { migratePlans } from "./plan/plans";
import { RedmineWebView, VIEW_TYPE_REDMINE_WEB } from "./web/RedmineWebView";
import { TicketTemplateModal } from "./template/TicketTemplateModal";
import { SAMPLE_TEMPLATE } from "./template/template";

export default class RedmineGanttPlugin extends Plugin {
	settings: RedmineGanttSettings;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.registerView(VIEW_TYPE_REDMINE_GANTT, (leaf) => new GanttView(leaf, this));
		this.registerView(VIEW_TYPE_REDMINE_WEB, (leaf) => new RedmineWebView(leaf, this));

		this.addRibbonIcon("gantt-chart", "Redmine Gantt を開く", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "edit-plans",
			name: "全体予定・個人予定を編集",
			callback: () => {
				new PlanModal(
					this.app,
					this.settings.planGroups,
					this.settings.planItems,
					{
						suggestNames: () => this.planSuggestNames(),
						assigneeColors: this.settings.assigneeColors,
					},
					(groups, items) => {
						this.settings.planGroups = groups;
						this.settings.planItems = items;
						void this.saveSettings();
						this.refreshGanttViews();
					}
				).open();
			},
		});

		this.addCommand({
			id: "open-gantt-view",
			name: "ガントチャートを開く",
			callback: () => void this.activateView(),
		});

		this.addRibbonIcon("copy-plus", "テンプレートからRedmineチケットを起票", () => {
			new TicketTemplateModal(this.app, this).open();
		});

		this.addCommand({
			id: "create-issue-from-template",
			name: "テンプレートからチケットを起票",
			callback: () => new TicketTemplateModal(this.app, this).open(),
		});

		this.addCommand({
			id: "create-issue-from-current-note",
			name: "現在のノートをテンプレートにしてチケットを起票",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (!checking) new TicketTemplateModal(this.app, this, file).open();
				return true;
			},
		});

		this.addCommand({
			id: "create-sample-template",
			name: "チケットテンプレートのサンプルを作成",
			callback: () => void this.createSampleTemplate(),
		});

		this.addSettingTab(new RedmineGanttSettingTab(this.app, this));
	}

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = null;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_REDMINE_GANTT);
		if (existing.length > 0) {
			leaf = existing[0];
		} else {
			leaf = workspace.getLeaf(true);
			await leaf.setViewState({ type: VIEW_TYPE_REDMINE_GANTT, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	/** テンプレートフォルダに書き方の見本ノートを作って開く(既にあればそれを開く) */
	async createSampleTemplate(): Promise<void> {
		const folder = normalizePath(this.settings.templateFolder || "/");
		const { vault } = this.app;
		if (folder !== "/" && !vault.getAbstractFileByPath(folder)) {
			await vault.createFolder(folder);
		}
		const path = normalizePath(`${folder}/月次リリース(サンプル).md`);
		let file = vault.getAbstractFileByPath(path);
		if (!file) {
			file = await vault.create(path, SAMPLE_TEMPLATE);
			new Notice(`サンプルを作成しました: ${path}`);
		}
		if (file instanceof TFile) {
			await this.app.workspace.getLeaf(false).openFile(file);
		}
	}

	/** Redmineの画面を右分割ペインのRedmineビューで開く(既に開いていればURLを差し替え) */
	async openRedmineWeb(url: string): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_REDMINE_WEB);
		let leaf: WorkspaceLeaf;
		if (existing.length > 0) {
			leaf = existing[0];
		} else {
			leaf = workspace.getLeaf("split", "vertical");
			await leaf.setViewState({ type: VIEW_TYPE_REDMINE_WEB, active: false });
		}
		const view = leaf.view;
		if (view instanceof RedmineWebView) {
			view.navigate(url);
		}
		await workspace.revealLeaf(leaf);
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		// 旧バージョンの「プロジェクト」型フィルタは負荷対策で廃止したため読み捨てる
		this.settings.filters = this.settings.filters.filter(
			(f) => f.type === "parent" || f.type === "query"
		);
		if (
			this.settings.activeFilter &&
			!this.settings.filters.some((f) => f.name === this.settings.activeFilter)
		) {
			this.settings.activeFilter = "";
		}
		// グループ導入前の予定(kind/owner)をグループへ振り分ける。IDを安定させるため変更があれば保存する
		if (migratePlans(this.settings)) {
			await this.saveSettings();
		}
	}

	/** 個人予定の担当者名のサジェスト候補(担当者の色分け設定+既存の担当者グループ) */
	planSuggestNames(): string[] {
		const names = new Set<string>();
		for (const entry of this.settings.assigneeColors) if (entry.name) names.add(entry.name);
		for (const group of this.settings.planGroups) {
			if (group.kind === "personal" && group.name) names.add(group.name);
		}
		return Array.from(names).sort((a, b) => a.localeCompare(b, "ja"));
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/** 開いているガントビューを再描画する(設定変更の即時反映用) */
	refreshGanttViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_REDMINE_GANTT)) {
			const view = leaf.view;
			if (view instanceof GanttView) {
				view.rerender();
			}
		}
	}
}
