import { App, Modal, Notice, TFile, normalizePath } from "obsidian";
import { archiveFileName, archiveResult, buildArchiveNote, type ArchiveInput } from "./archive";
import type RedmineGanttPlugin from "../main";
import { RedmineClient } from "../redmine/client";
import type {
	IssueCustomFieldDef,
	RedmineIssue,
	RedmineIssueCreate,
	RedmineNamedRef,
	RedmineProject,
	RedmineVersion,
} from "../redmine/types";
import {
	FIELD_LABELS,
	ISSUE_FIELDS,
	IssueTemplate,
	Segment,
	TemplateVar,
	TicketTemplate,
	missingVars,
	parseCustomFieldValue,
	parseTemplate,
	renderSegments,
	renderText,
} from "./template";

/** テンプレートの project ごとに取得する、名前→ID解決と選択肢のための情報 */
interface ProjectMeta {
	project: RedmineProject;
	members: RedmineNamedRef[];
	versions: RedmineVersion[];
	/** チケットのカスタムフィールド(名前→ID の解決用) */
	customFields: IssueCustomFieldDef[];
}

/** 変数を置換し、名前をIDへ解決した登録直前のチケット */
interface Draft {
	label: string;
	payload: RedmineIssueCreate | null;
	/** 登録後に「関連している」で関連付けるチケット番号(先頭チケットのみ) */
	relates: number[];
	errors: string[];
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VAR_TYPE_HINT: Record<TemplateVar["type"], string> = {
	text: "",
	multiline: "複数行",
	date: "日付",
	member: "メンバー",
	version: "バージョン",
};

/** テンプレートフォルダ内のノート一覧(パス順) */
export function listTemplateFiles(app: App, folder: string): TFile[] {
	const prefix = folder ? folder.replace(/\/+$/, "") + "/" : "";
	return app.vault
		.getMarkdownFiles()
		.filter((f) => f.path.startsWith(prefix))
		.sort((a, b) => a.path.localeCompare(b.path, "ja"));
}

/**
 * テンプレートからチケットを起票するモーダル。
 * 左に「書き換える項目」の入力欄、右に置換後のプレビューを並べ、
 * 先頭チケット → 子チケットの順に POST /issues.json で登録する。
 */
export interface TicketTemplatePanelOptions {
	initialFile?: TFile;
	/**
	 * ビューの中に埋め込んで使う。テンプレートは外側の一覧で選ぶので見出しの選択欄を出さず、
	 * 「キャンセル」の代わりに登録後の「続けて登録」を出す
	 */
	embedded?: boolean;
	/** キャンセル・閉じる・ノートを開くを押したとき(モーダルを閉じる) */
	onClose?: () => void;
	/** この操作で1件以上登録したとき(ガントビューの再取得用) */
	onCreated?: () => void;
}

/**
 * テンプレートからの起票フォーム本体。モーダル(TicketTemplateModal)とガントビューの「チケット登録」表示の両方で使う。
 */
export class TicketTemplatePanel {
	private client: RedmineClient;
	private files: TFile[] = [];
	private file: TFile | null = null;
	private template: TicketTemplate | null = null;
	private values: Record<string, string> = {};
	private meta: ProjectMeta | null = null;
	private metaError = "";
	private metaCache = new Map<string, ProjectMeta>();
	/** 登録済みのチケット(テンプレート内の並び順)。途中で失敗したとき、再実行で二重登録しないために保持する */
	private created: (RedmineIssue | null)[] = [];
	private submitting = false;
	private submitError = "";
	/** 読み込みの世代。テンプレートを素早く切り替えたとき、古い読み込み結果で上書きしないため */
	private loadSeq = 0;

	private formEl: HTMLElement;
	private previewEl: HTMLElement;
	private footerEl: HTMLElement;

	constructor(
		private app: App,
		private plugin: RedmineGanttPlugin,
		private contentEl: HTMLElement,
		private opts: TicketTemplatePanelOptions = {}
	) {
		this.client = new RedmineClient(plugin.settings);
		this.file = opts.initialFile ?? null;
	}

	get currentFile(): TFile | null {
		return this.file;
	}

	/** 別のテンプレートに切り替える(入力値はそのテンプレートの前回値になる) */
	setFile(file: TFile): void {
		this.file = file;
		this.render();
	}

	private close(): void {
		this.opts.onClose?.();
	}

	render(): void {
		this.files = listTemplateFiles(this.app, this.plugin.settings.templateFolder);
		if (this.file && !this.files.includes(this.file)) this.files.unshift(this.file);
		if (!this.file) this.file = this.files[0] ?? null;

		const { contentEl } = this;
		contentEl.empty();
		if (!this.file) {
			contentEl.createDiv({
				cls: "rg-tpl-empty",
				text:
					`テンプレートがありません。フォルダ「${this.plugin.settings.templateFolder}」にノートを作成してください。\n` +
					"コマンド「チケットテンプレートのサンプルを作成」で書き方の見本を作れます。",
			});
			return;
		}

		const header = contentEl.createDiv({ cls: "rg-tpl-header" });
		if (this.opts.embedded) {
			header.createDiv({ cls: "rg-tpl-title", text: this.file.basename });
		} else {
			header.createSpan({ text: "テンプレート" });
			const select = header.createEl("select", { cls: "dropdown" });
			for (const file of this.files) {
				select.createEl("option", { text: file.basename, value: file.path });
			}
			select.value = this.file.path;
			select.addEventListener("change", () => {
				this.file = this.files.find((f) => f.path === select.value) ?? null;
				void this.loadTemplate(true);
			});
		}
		const reloadBtn = header.createEl("button", { text: "再読込" });
		reloadBtn.setAttr("title", "ノートを編集したあとに読み込み直す(入力値は保持)");
		reloadBtn.addEventListener("click", () => void this.loadTemplate(false));
		const openBtn = header.createEl("button", { text: "ノートを開く" });
		openBtn.addEventListener("click", () => {
			if (!this.file) return;
			// ビュー内では表示中のガントを置き換えないよう新しいタブで開く
			void this.app.workspace.getLeaf(this.opts.embedded ? "tab" : false).openFile(this.file);
			this.close();
		});

		const body = contentEl.createDiv({ cls: "rg-tpl-body" });
		this.formEl = body.createDiv({ cls: "rg-tpl-form" });
		this.previewEl = body.createDiv({ cls: "rg-tpl-preview" });
		this.footerEl = contentEl.createDiv({ cls: "rg-tpl-footer" });

		void this.loadTemplate(true);
	}


	/** ノートを読んでテンプレートを解析し、プロジェクトの選択肢を取得して描画する */
	private async loadTemplate(resetValues: boolean): Promise<void> {
		const file = this.file;
		if (!file) return;
		const seq = ++this.loadSeq;
		this.template = null;
		this.meta = null;
		this.metaError = "";
		this.submitError = "";
		this.created = [];
		this.formEl.empty();
		this.previewEl.empty();
		this.footerEl.empty();
		this.formEl.createDiv({ cls: "rg-tpl-note", text: "読み込み中…" });

		const template = parseTemplate(await this.app.vault.read(file));
		if (seq !== this.loadSeq) return;
		this.template = template;
		if (resetValues) {
			this.values = { ...(this.plugin.settings.templateLastValues[file.path] ?? {}) };
		}

		if (template.project) {
			try {
				this.meta = await this.fetchMeta(template.project);
			} catch (e) {
				this.metaError = e instanceof Error ? e.message : String(e);
			}
			if (seq !== this.loadSeq) return;
		}
		// 選択肢にない前回値(退任したメンバー、終了したバージョン)は引き継がない
		for (const v of template.vars) {
			const options = this.optionsFor(v);
			if (options && !options.includes(this.values[v.name] ?? "")) delete this.values[v.name];
		}
		this.renderForm();
		this.update();
	}

	private async fetchMeta(projectKey: string): Promise<ProjectMeta> {
		const cached = this.metaCache.get(projectKey);
		if (cached) return cached;
		const project = await this.client.fetchProjectWithTrackers(projectKey);
		// メンバー・バージョンは権限によって取得できないことがある。その場合は候補なしで続行する
		const [members, versions, customFields] = await Promise.all([
			this.client.fetchProjectMembers(project.id).catch(() => []),
			this.client.fetchVersions(project.id).catch(() => []),
			this.client.fetchIssueCustomFields(project.id).catch(() => []),
		]);
		const meta = { project, members, versions, customFields };
		this.metaCache.set(projectKey, meta);
		return meta;
	}

	/** 選択式の変数の候補。候補を取得できなかった場合は null(テキスト入力にする) */
	private optionsFor(v: TemplateVar): string[] | null {
		if (!this.meta) return null;
		if (v.type === "member" && this.meta.members.length > 0) {
			return this.meta.members.map((m) => m.name).sort((a, b) => a.localeCompare(b, "ja"));
		}
		if (v.type === "version" && this.meta.versions.length > 0) {
			const open = this.meta.versions.filter((ver) => ver.status === "open");
			return (open.length > 0 ? open : this.meta.versions).map((ver) => ver.name);
		}
		return null;
	}

	private renderForm(): void {
		const template = this.template;
		if (!template) return;
		const el = this.formEl;
		el.empty();
		el.createDiv({ cls: "rg-tpl-section", text: "書き換える項目" });
		if (template.vars.length === 0) {
			el.createDiv({
				cls: "rg-tpl-note",
				text: "このテンプレートに変数はありません。{{名前}} と書いた箇所が入力欄になります。",
			});
		}
		for (const v of template.vars) {
			const row = el.createEl("label", { cls: "rg-tpl-field" });
			const name = row.createDiv({ cls: "rg-tpl-field-name", text: v.name });
			const hint = [VAR_TYPE_HINT[v.type], v.optional ? "任意" : ""].filter(Boolean).join("・");
			if (hint) name.createSpan({ cls: "rg-tpl-field-hint", text: hint });

			const options = this.optionsFor(v);
			let input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
			if (options) {
				input = row.createEl("select", { cls: "dropdown" });
				input.createEl("option", { text: "(選択してください)", value: "" });
				for (const option of options) input.createEl("option", { text: option, value: option });
			} else if (v.type === "multiline") {
				// 改版内容の箇条書きなど、行をまとめて入れる欄。値の改行はそのまま説明に入る
				input = row.createEl("textarea", { attr: { rows: "4" } });
			} else {
				input = row.createEl("input", { type: v.type === "date" ? "date" : "text" });
			}
			input.value = this.values[v.name] ?? "";
			const onChange = () => {
				this.values[v.name] = input.value;
				this.update();
			};
			// テキスト欄に change も付けると、フォーカスが外れた瞬間(=登録ボタンを押した瞬間)に
			// フッターが描き直されてクリックが失われるため、イベントは1種類だけにする
			input.addEventListener(options ? "change" : "input", onChange);
		}
	}

	/** 入力値からプレビューとフッター(登録ボタンの可否)を作り直す。入力欄は触らない */
	private update(): void {
		const template = this.template;
		if (!template) return;
		const drafts = this.buildDrafts(template);
		this.renderPreview(template, drafts);
		this.renderFooter(template, drafts);
	}

	private resolveByName<T extends RedmineNamedRef>(list: T[], name: string): T | undefined {
		return list.find((item) => item.name === name) ?? list.find((item) => String(item.id) === name);
	}

	private buildDrafts(template: TicketTemplate): Draft[] {
		const meta = this.meta;
		const single = template.issues.length === 1;
		return template.issues.map((issue, index) => {
			const label = single ? "" : index === 0 ? "親" : `子${index}`;
			const errors: string[] = [];
			const field = (key: (typeof ISSUE_FIELDS)[number]) => renderText(issue.fields[key] ?? "", this.values);
			const subject = renderText(issue.subject, this.values);
			if (!subject) errors.push("題名が空です");
			else if (subject.length > 255) errors.push(`題名が長すぎます(${subject.length}文字。上限255文字)`);
			if (!meta) return { label, payload: null, relates: [], errors };

			const payload: RedmineIssueCreate = { project_id: meta.project.id, subject };
			const description = renderText(issue.description, this.values);
			if (description) payload.description = description;

			const tracker = field("tracker");
			if (tracker) {
				const hit = this.resolveByName(meta.project.trackers ?? [], tracker);
				if (hit) payload.tracker_id = hit.id;
				else errors.push(`トラッカー「${tracker}」がプロジェクトにありません`);
			}
			const assignee = field("assignee");
			if (assignee) {
				const hit = this.resolveByName(meta.members, assignee);
				if (hit) payload.assigned_to_id = hit.id;
				else errors.push(`担当者「${assignee}」がプロジェクトのメンバーに見つかりません`);
			}
			const version = field("version");
			if (version) {
				const hit = this.resolveByName(meta.versions, version);
				if (hit) payload.fixed_version_id = hit.id;
				else errors.push(`対象バージョン「${version}」がプロジェクトにありません`);
			}
			for (const key of ["start_date", "due_date"] as const) {
				const value = field(key);
				if (!value) continue;
				if (DATE_PATTERN.test(value)) payload[key] = value;
				else errors.push(`${FIELD_LABELS[key]}「${value}」は YYYY-MM-DD 形式ではありません`);
			}
			const doneRatio = field("done_ratio");
			if (doneRatio) {
				const n = Number(doneRatio.replace(/%$/, "").trim());
				if (Number.isInteger(n) && n >= 0 && n <= 100) payload.done_ratio = n;
				else errors.push(`進捗率「${doneRatio}」は 0〜100 の整数で書いてください`);
			}
			for (const [key, raw] of Object.entries(issue.customFields)) {
				const value = renderText(raw, this.values);
				if (!value) continue;
				const def = /^\d+$/.test(key)
					? meta.customFields.find((f) => f.id === Number(key))
					: this.resolveByName(meta.customFields, key);
				const id = /^\d+$/.test(key) ? Number(key) : def?.id;
				if (id === undefined) {
					errors.push(
						`カスタムフィールド「${key}」が見つかりません` +
							(meta.customFields.length > 0 ? `(候補: ${meta.customFields.map((f) => f.name).join("、")})` : "")
					);
					continue;
				}
				const parsed = parseCustomFieldValue(value);
				let items: string[];
				if (parsed.kind === "all") {
					if (!def?.possibleValues?.length) {
						errors.push(
							`カスタムフィールド「${key}」の「*」(全選択)は選択肢を取得できる管理者のみ使えます。` +
								"選択肢を [値1, 値2] の形で並べてください"
						);
						continue;
					}
					items = def.possibleValues;
				} else {
					items = parsed.kind === "list" ? parsed.values : [parsed.value];
				}
				// ユーザー形式のフィールド(チケット返却先など)はユーザーIDで送る。メンバー名で書けるようにする
				const isUserField =
					def?.format === "user" ||
					(!def?.format && !!def && def.seenValues.length > 0 && def.seenValues.every((v) => /^\d+$/.test(v)));
				if (isUserField) {
					items = items.map((item) => {
						if (/^\d+$/.test(item)) return item;
						const member = this.resolveByName(meta.members, item);
						return member ? String(member.id) : item;
					});
				}
				(payload.custom_fields ??= []).push({ id, value: parsed.kind === "single" ? items[0] : items });
			}
			if (payload.start_date && payload.due_date && payload.start_date > payload.due_date) {
				errors.push("期日が開始日より前です");
			}
			if (index === 0) {
				const parent = renderText(template.parent, this.values).replace(/^#/, "");
				if (parent) {
					if (/^\d+$/.test(parent)) payload.parent_issue_id = Number(parent);
					else errors.push(`親チケット「${parent}」はチケット番号ではありません`);
				}
			}
			const relates: number[] = [];
			if (index === 0) {
				for (const raw of renderText(template.relates, this.values).split(/[,、\s]+/)) {
					const no = raw.replace(/^#/, "");
					if (!no) continue;
					if (/^\d+$/.test(no)) relates.push(Number(no));
					else errors.push(`関連チケット「${raw}」はチケット番号ではありません`);
				}
			}
			return { label, payload, relates, errors };
		});
	}

	private appendSegments(el: HTMLElement, segments: Segment[]): void {
		for (const segment of segments) {
			if (segment.kind === "plain") el.appendText(segment.text);
			else el.createSpan({ cls: `rg-tpl-${segment.kind}`, text: segment.text });
		}
	}

	private renderPreview(template: TicketTemplate, drafts: Draft[]): void {
		const el = this.previewEl;
		const scrollTop = el.scrollTop;
		el.empty();
		el.createDiv({ cls: "rg-tpl-section", text: `プレビュー(登録される内容・${template.issues.length}件)` });
		template.issues.forEach((issue: IssueTemplate, index) => {
			const draft = drafts[index];
			const done = this.created[index];
			const card = el.createDiv({ cls: "rg-tpl-card" });
			if (index > 0) card.addClass("is-child");
			if (done) card.addClass("is-done");

			const head = card.createDiv({ cls: "rg-tpl-card-head" });
			if (draft.label) head.createSpan({ cls: "rg-tpl-badge", text: draft.label });
			const subject = head.createSpan({ cls: "rg-tpl-subject" });
			this.appendSegments(subject, renderSegments(issue.subject, this.values));
			if (done) {
				const link = head.createEl("a", {
					cls: "rg-tpl-done",
					text: `#${done.id} 登録済み`,
					href: this.client.issueUrl(done.id),
				});
				link.setAttr("target", "_blank");
			}

			const metaRow = card.createDiv({ cls: "rg-tpl-card-meta" });
			for (const key of ISSUE_FIELDS) {
				const raw = issue.fields[key];
				if (!raw) continue;
				const item = metaRow.createSpan({ cls: "rg-tpl-meta-item" });
				item.createSpan({ cls: "rg-tpl-meta-label", text: FIELD_LABELS[key] });
				this.appendSegments(item, renderSegments(raw, this.values));
			}
			for (const [key, raw] of Object.entries(issue.customFields)) {
				if (!raw) continue;
				const item = metaRow.createSpan({ cls: "rg-tpl-meta-item" });
				item.createSpan({ cls: "rg-tpl-meta-label", text: key });
				this.appendSegments(item, renderSegments(raw, this.values));
			}
			if (index === 0 && template.relates) {
				const item = metaRow.createSpan({ cls: "rg-tpl-meta-item" });
				item.createSpan({ cls: "rg-tpl-meta-label", text: "関連チケット" });
				this.appendSegments(item, renderSegments(template.relates, this.values));
			}
			if (index === 0 && template.parent) {
				const item = metaRow.createSpan({ cls: "rg-tpl-meta-item" });
				item.createSpan({ cls: "rg-tpl-meta-label", text: "親チケット" });
				this.appendSegments(item, renderSegments(template.parent, this.values));
			}

			if (issue.description) {
				const desc = card.createDiv({ cls: "rg-tpl-desc" });
				this.appendSegments(desc, renderSegments(issue.description, this.values));
			}
			for (const error of draft.errors) {
				card.createDiv({ cls: "rg-tpl-card-error", text: error });
			}
		});
		el.scrollTop = scrollTop;
	}

	private renderFooter(template: TicketTemplate, drafts: Draft[]): void {
		const el = this.footerEl;
		el.empty();
		const allDone = template.issues.every((_, index) => this.created[index]);
		const doneCount = this.created.filter(Boolean).length;

		const problems: string[] = [...template.errors];
		if (this.metaError) problems.push(`プロジェクト「${template.project}」を取得できません: ${this.metaError}`);
		const missing = missingVars(template, this.values);
		if (missing.length > 0) problems.push(`未入力: ${missing.join("、")}`);
		const errorCount = drafts.reduce((sum, draft) => sum + draft.errors.length, 0);
		if (errorCount > 0 && missing.length === 0) problems.push("プレビューに赤字で示した項目を修正してください");

		const status = el.createDiv({ cls: "rg-tpl-status" });
		if (this.meta) {
			status.createDiv({
				cls: "rg-tpl-target",
				text: `登録先: ${this.meta.project.name}` + (template.issues.length > 1 ? `(親1件+子${template.issues.length - 1}件)` : ""),
			});
		}
		if (allDone) {
			status.createDiv({ cls: "rg-tpl-ok", text: `${doneCount}件のチケットを登録しました。` });
		} else {
			for (const problem of problems) status.createDiv({ cls: "rg-tpl-problem", text: problem });
		}
		if (this.submitError) {
			status.createDiv({
				cls: "rg-tpl-problem",
				text:
					`登録に失敗しました(${doneCount}件は登録済み):\n${this.submitError}` +
					(doneCount > 0 ? "\n内容を直して「残りを登録」を押すと、未登録の分だけを登録します。" : ""),
			});
		}

		const buttons = el.createDiv({ cls: "rg-tpl-buttons" });
		if (this.opts.embedded) {
			if (allDone) {
				const againBtn = buttons.createEl("button", { text: "続けて登録" });
				againBtn.setAttr("title", "入力値を残したまま、新しいチケットとして登録し直す");
				againBtn.addEventListener("click", () => void this.loadTemplate(false));
			}
		} else {
			const closeBtn = buttons.createEl("button", { text: allDone ? "閉じる" : "キャンセル" });
			closeBtn.addEventListener("click", () => this.close());
		}
		if (allDone) {
			const first = this.created[0];
			if (first) {
				const openBtn = buttons.createEl("button", { cls: "mod-cta", text: `#${first.id} をRedmineで開く` });
				openBtn.addEventListener("click", () => window.open(this.client.issueUrl(first.id)));
			}
			return;
		}
		const submitBtn = buttons.createEl("button", {
			cls: "mod-cta",
			text: this.submitting ? "登録中…" : doneCount > 0 ? "残りを登録" : "登録する",
		});
		submitBtn.disabled = this.submitting || !this.meta || problems.length > 0;
		submitBtn.addEventListener("click", () => void this.submit());
	}

	/** 先頭チケット → 子チケットの順に登録する。失敗したらそこで止め、登録済みの分は保持する */
	private async submit(): Promise<void> {
		const template = this.template;
		const file = this.file;
		if (!template || !file || this.submitting) return;
		const drafts = this.buildDrafts(template);
		if (drafts.some((draft) => !draft.payload || draft.errors.length > 0)) return;

		this.submitting = true;
		this.submitError = "";
		this.update();
		// この操作で登録を試みたチケット(「残りを登録」では登録済みの分を除く)。記録ノートに残す
		const attempted = drafts.map((_, index) => !this.created[index]);
		try {
			for (let index = 0; index < drafts.length; index++) {
				if (this.created[index]) continue;
				const payload = { ...(drafts[index].payload as RedmineIssueCreate) };
				if (index > 0) payload.parent_issue_id = (this.created[0] as RedmineIssue).id;
				const issue = await this.client.createIssue(payload);
				this.created[index] = issue;
				this.update();
				for (const to of drafts[index].relates) {
					try {
						await this.client.createRelation(issue.id, to);
					} catch (e) {
						const message = e instanceof Error ? e.message : String(e);
						throw new Error(`#${issue.id} は登録しましたが、関連チケット #${to} を付けられませんでした(Redmineで手動で追加してください): ${message}`);
					}
				}
			}
			new Notice(`Redmine: ${drafts.length}件のチケットを登録しました`);
			this.plugin.settings.templateLastValues[file.path] = { ...this.values };
			await this.plugin.saveSettings();
		} catch (e) {
			this.submitError = e instanceof Error ? e.message : String(e);
			console.error("[Redmine Gantt] テンプレートからの起票に失敗", e);
		} finally {
			this.submitting = false;
			this.update();
		}
		if (attempted.some((tried, index) => tried && this.created[index])) this.opts.onCreated?.();
		if (attempted.some(Boolean)) await this.writeArchive(template, file);
	}

	/** 起票結果を記録フォルダにノートとして残す。記録の失敗は起票の結果に影響させない */
	private async writeArchive(template: TicketTemplate, file: TFile): Promise<void> {
		const folder = this.plugin.settings.templateArchiveFolder;
		if (!folder) return;
		const input: ArchiveInput = {
			template,
			templatePath: file.path,
			projectName: this.meta?.project.name ?? template.project,
			values: { ...this.values },
			issues: template.issues.map((_, index) => {
				const issue = this.created[index];
				return issue ? { id: issue.id, url: this.client.issueUrl(issue.id) } : { id: null, url: null };
			}),
			error: this.submitError,
			at: new Date(),
		};
		try {
			const { vault } = this.app;
			const dir = normalizePath(folder);
			if (!vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
			const base = normalizePath(`${dir}/${archiveFileName(input)}`);
			let path = `${base}.md`;
			for (let n = 2; vault.getAbstractFileByPath(path); n++) path = `${base} (${n}).md`;
			await vault.create(path, buildArchiveNote(input));
			if (archiveResult(input) !== "成功") new Notice(`Redmine: 失敗の記録を残しました: ${path}`);
		} catch (e) {
			console.error("[Redmine Gantt] 起票結果の記録に失敗", e);
			new Notice("Redmine: 起票結果の記録ノートを作成できませんでした");
		}
	}
}

/** テンプレートからチケットを起票するモーダル(コマンド・リボンから開く) */
export class TicketTemplateModal extends Modal {
	constructor(app: App, private plugin: RedmineGanttPlugin, private initialFile?: TFile) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("rg-tpl-modal");
		this.titleEl.setText("テンプレートからチケットを起票");
		new TicketTemplatePanel(this.app, this.plugin, this.contentEl, {
			initialFile: this.initialFile,
			onClose: () => this.close(),
		}).render();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
