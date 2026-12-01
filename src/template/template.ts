/**
 * チケットテンプレートの解析と変数の置換。
 * Obsidian に依存しない純粋な処理だけを置く(単体で検証できるようにするため)。
 *
 * テンプレートはVault内のノートで、次の形をとる:
 *
 *   ---
 *   project: my-project
 *   tracker: 作業
 *   subject: "【{{リリース月}}】{{バージョン:version}} リリース作業"
 *   assignee: "{{担当者:member}}"
 *   due_date: "{{リリース日:date}}"
 *   done_ratio: 0
 *   cf_納期: "{{リリース日:date}}"      ← cf_ に続けてカスタムフィールドの名前(または数値ID)
 *   ---
 *   親チケット(または単独チケット)の説明…
 *
 *   # 子チケット: 事前確認
 *   due_date: {{確認日:date}}
 *
 *   子チケットの説明…
 */

export type VarType = "text" | "multiline" | "date" | "member" | "version";

export interface TemplateVar {
	name: string;
	type: VarType;
	/** 「{{名前?}}」のように ? が付いた変数は未入力でも登録できる */
	optional: boolean;
}

/** チケットに設定できる項目(値は変数を含む生の文字列) */
export const ISSUE_FIELDS = ["tracker", "assignee", "version", "start_date", "due_date", "done_ratio"] as const;
export type IssueField = (typeof ISSUE_FIELDS)[number];

export const FIELD_LABELS: Record<IssueField, string> = {
	tracker: "トラッカー",
	assignee: "担当者",
	version: "対象バージョン",
	start_date: "開始日",
	due_date: "期日",
	done_ratio: "進捗率",
};

/** frontmatter でカスタムフィールドを指定するキーの接頭辞(cf_割振グループ: 基盤G など) */
export const CUSTOM_FIELD_PREFIX = "cf_";

export interface IssueTemplate {
	subject: string;
	description: string;
	fields: Partial<Record<IssueField, string>>;
	/** カスタムフィールド。キーはフィールド名または数値ID、値は変数を含む生の文字列 */
	customFields: Record<string, string>;
}

export interface TicketTemplate {
	/** プロジェクトの識別子または数値ID */
	project: string;
	/** 先頭チケットの親にする既存チケット番号(任意。変数を含められる) */
	parent: string;
	/** 先頭チケットに「関連している」で関連付ける既存チケット番号(カンマ区切りで複数可。変数を含められる) */
	relates: string;
	/** 先頭が親(または単独)チケット、2件目以降がその子チケット */
	issues: IssueTemplate[];
	vars: TemplateVar[];
	/** テンプレートの書き方の誤り(あれば登録できない) */
	errors: string[];
}

const VAR_PATTERN = /\{\{\s*([^{}:?]+?)\s*(?::\s*([A-Za-z]+)\s*)?(\?)?\s*\}\}/g;
const CHILD_HEADING = /^#\s*子チケット\s*[::]\s*(.*)$/;
const VAR_TYPES: VarType[] = ["text", "multiline", "date", "member", "version"];

/** ノート全文を frontmatter(key: value の並び)と本文に分ける */
export function splitFrontmatter(content: string): { frontmatter: Record<string, string>; body: string } {
	const text = content.replace(/\r\n/g, "\n");
	const m = text.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
	if (!m) return { frontmatter: {}, body: text };
	return { frontmatter: parseKeyValues(m[1].split("\n")), body: text.slice(m[0].length) };
}

/**
 * 「key: value」形式の行を読む。YAMLパーサーは使わない:
 * 値が {{ で始まると YAML ではフロー記法と解釈されてエラーになるため、
 * 引用符なしでも書けるように単純な行単位の解析にしている。
 */
function parseKeyValues(lines: string[]): Record<string, string> {
	const result: Record<string, string> = {};
	for (const line of lines) {
		// cf_ のキーにはカスタムフィールド名(日本語・空白なし)が続くため、キーはコロンまでを取る
		const m = line.match(/^([A-Za-z_][^\s:]*)\s*:\s*(.*)$/);
		if (!m) continue;
		const key = isCustomFieldKey(m[1]) ? CUSTOM_FIELD_PREFIX + m[1].slice(CUSTOM_FIELD_PREFIX.length) : m[1].toLowerCase();
		result[key] = unquote(m[2].trim());
	}
	return result;
}

function unquote(value: string): string {
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		try {
			return String(JSON.parse(value));
		} catch {
			return value.slice(1, -1);
		}
	}
	if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
		return value.slice(1, -1).replace(/''/g, "'");
	}
	return value;
}

/** カスタムフィールドの値の書き方: 「[a, b]」は複数選択、「*」は全選択肢 */
export type CustomFieldValue = { kind: "single"; value: string } | { kind: "list"; values: string[] } | { kind: "all" };

export function parseCustomFieldValue(value: string): CustomFieldValue {
	const text = value.trim();
	if (text === "*") return { kind: "all" };
	const m = text.match(/^\[([\s\S]*)\]$/);
	if (!m) return { kind: "single", value: text };
	const values = m[1]
		.split(/[,、\n]/)
		.map((v) => unquote(v.trim()))
		.filter(Boolean);
	return { kind: "list", values };
}

function isCustomFieldKey(key: string): boolean {
	return key.length > CUSTOM_FIELD_PREFIX.length && key.slice(0, CUSTOM_FIELD_PREFIX.length).toLowerCase() === CUSTOM_FIELD_PREFIX;
}

function pickCustomFields(source: Record<string, string>): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (isCustomFieldKey(key)) fields[key.slice(CUSTOM_FIELD_PREFIX.length)] = value;
	}
	return fields;
}

function pickFields(source: Record<string, string>): Partial<Record<IssueField, string>> {
	const fields: Partial<Record<IssueField, string>> = {};
	for (const key of ISSUE_FIELDS) {
		if (key in source) fields[key] = source[key];
	}
	return fields;
}

export function parseTemplate(content: string): TicketTemplate {
	const { frontmatter, body } = splitFrontmatter(content);
	const errors: string[] = [];
	const baseFields = pickFields(frontmatter);
	const baseCustomFields = pickCustomFields(frontmatter);

	// 本文を「# 子チケット: 題名」の見出しで区切る。最初の見出しより前が先頭チケットの説明
	const sections: { subject: string | null; lines: string[] }[] = [{ subject: null, lines: [] }];
	for (const line of body.split("\n")) {
		const m = line.match(CHILD_HEADING);
		if (m) sections.push({ subject: m[1].trim(), lines: [] });
		else sections[sections.length - 1].lines.push(line);
	}

	const issues: IssueTemplate[] = sections.map((section, index) => {
		if (section.subject === null) {
			return {
				subject: frontmatter.subject ?? "",
				description: section.lines.join("\n").trim(),
				fields: { ...baseFields },
				customFields: { ...baseCustomFields },
			};
		}
		// 見出し直後の「key: value」行(空行まで)は、その子チケットだけの上書き指定
		const overrideLines: string[] = [];
		let i = 0;
		while (
			i < section.lines.length &&
			/^(tracker|assignee|version|start_date|due_date|done_ratio|cf_[^\s:]+)\s*:/i.test(section.lines[i])
		) {
			overrideLines.push(section.lines[i]);
			i++;
		}
		const overrides = parseKeyValues(overrideLines);
		if (!section.subject) errors.push(`${index}件目の子チケットに題名がありません(「# 子チケット: 題名」と書いてください)`);
		return {
			subject: section.subject,
			description: section.lines.slice(i).join("\n").trim(),
			fields: { ...baseFields, ...pickFields(overrides) },
			customFields: { ...baseCustomFields, ...pickCustomFields(overrides) },
		};
	});

	if (!frontmatter.project) errors.push("frontmatter に project(プロジェクト識別子)がありません");
	if (!frontmatter.subject) errors.push("frontmatter に subject(題名)がありません");

	const template: TicketTemplate = {
		project: frontmatter.project ?? "",
		parent: frontmatter.parent ?? "",
		relates: frontmatter.relates ?? "",
		issues,
		vars: [],
		errors,
	};
	template.vars = collectVars(template, errors);
	return template;
}

/** テンプレート全体から変数を出現順に集める。型は最初に明示された箇所のものを採用する */
function collectVars(template: TicketTemplate, errors: string[]): TemplateVar[] {
	const texts: string[] = [template.parent, template.relates];
	for (const issue of template.issues) {
		texts.push(issue.subject);
		for (const key of ISSUE_FIELDS) texts.push(issue.fields[key] ?? "");
		texts.push(...Object.values(issue.customFields));
		texts.push(issue.description);
	}
	const vars = new Map<string, { type: VarType | null; optional: boolean }>();
	for (const text of texts) {
		for (const m of text.matchAll(VAR_PATTERN)) {
			const name = m[1];
			let type: VarType | null = null;
			if (m[2]) {
				const t = m[2].toLowerCase() as VarType;
				if (VAR_TYPES.includes(t)) type = t;
				else errors.push(`変数「${name}」の種類「${m[2]}」は使えません(text / multiline / date / member / version)`);
			}
			const entry = vars.get(name) ?? { type: null, optional: false };
			if (type && entry.type && entry.type !== type) {
				errors.push(`変数「${name}」に複数の種類(${entry.type} / ${type})が指定されています`);
			}
			entry.type = entry.type ?? type;
			entry.optional = entry.optional || m[3] === "?";
			vars.set(name, entry);
		}
	}
	return Array.from(vars, ([name, v]) => ({ name, type: v.type ?? "text", optional: v.optional }));
}

/** プレビューで置換箇所を色分けするための断片 */
export interface Segment {
	text: string;
	kind: "plain" | "value" | "missing";
}

/** 変数を値に置き換える。未入力の変数は「{{名前}}」のまま missing として残す */
export function renderSegments(text: string, values: Record<string, string>): Segment[] {
	const segments: Segment[] = [];
	let last = 0;
	for (const m of text.matchAll(VAR_PATTERN)) {
		const index = m.index ?? 0;
		if (index > last) segments.push({ text: text.slice(last, index), kind: "plain" });
		const value = (values[m[1]] ?? "").trim();
		if (value) segments.push({ text: value, kind: "value" });
		else if (m[3] !== "?") segments.push({ text: `{{${m[1]}}}`, kind: "missing" });
		last = index + m[0].length;
	}
	if (last < text.length) segments.push({ text: text.slice(last), kind: "plain" });
	return segments;
}

export function renderText(text: string, values: Record<string, string>): string {
	return renderSegments(text, values)
		.map((s) => s.text)
		.join("")
		.trim();
}

/** 必須なのに未入力の変数名 */
export function missingVars(template: TicketTemplate, values: Record<string, string>): string[] {
	return template.vars.filter((v) => !v.optional && !(values[v.name] ?? "").trim()).map((v) => v.name);
}

export const SAMPLE_TEMPLATE = `---
project: my-project
tracker: 作業
subject: "【{{リリース月}}】{{バージョン:version}} リリース作業"
assignee: "{{担当者:member}}"
version: "{{バージョン:version}}"
due_date: "{{リリース日:date}}"
---
{{バージョン}} を {{リリース日}} にリリースする。

## 変更点
{{変更点}}

## 備考
{{備考?}}

# 子チケット: 【{{リリース月}}】{{バージョン}} リリース前確認
due_date: {{確認期日:date}}

リリース前のチェックリストを実施する。

- [ ] テスト結果の確認
- [ ] リリースノートの確認

# 子チケット: 【{{リリース月}}】{{バージョン}} 本番リリース

{{リリース日}} に本番環境へリリースする。
`;
