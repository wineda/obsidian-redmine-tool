/**
 * テンプレートからの起票結果を記録ノート(Markdown)にする。
 * 成功・失敗のどちらでも1回の登録操作につき1ノートを作る。Obsidian に依存しない純粋な処理だけを置く。
 */
import { FIELD_LABELS, ISSUE_FIELDS, renderText, type TicketTemplate } from "./template";

export interface ArchiveIssue {
	/** 登録できたチケットの番号。未登録なら null */
	id: number | null;
	url: string | null;
}

export interface ArchiveInput {
	template: TicketTemplate;
	templatePath: string;
	projectName: string;
	values: Record<string, string>;
	issues: ArchiveIssue[];
	/** 失敗したときのエラーメッセージ(成功時は空) */
	error: string;
	at: Date;
}

export type ArchiveResult = "成功" | "一部失敗" | "失敗";

export function archiveResult(input: ArchiveInput): ArchiveResult {
	const done = input.issues.filter((issue) => issue.id !== null).length;
	if (!input.error && done === input.issues.length) return "成功";
	return done > 0 ? "一部失敗" : "失敗";
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

function formatDateTime(d: Date): string {
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 記録ノートのファイル名(拡張子なし)。日時 + 結果 + 先頭チケットの題名 */
export function archiveFileName(input: ArchiveInput): string {
	const d = input.at;
	const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
	const subject = renderText(input.template.issues[0]?.subject ?? "", input.values)
		.replace(/[\\/:*?"<>|#^[\]\n\r]/g, "_")
		.slice(0, 80)
		.trim();
	return `${stamp}_${archiveResult(input)}${subject ? `_${subject}` : ""}`;
}

/** 本文の Markdown(見出しなど)がノートの構造を崩さないよう、内容より長いフェンスで囲む */
function fence(text: string): string {
	const longest = Math.max(3, ...Array.from(text.matchAll(/~{3,}/g), (m) => m[0].length + 1));
	const f = "~".repeat(longest);
	return `${f}\n${text}\n${f}`;
}

function yamlString(value: string): string {
	return JSON.stringify(value);
}

export function buildArchiveNote(input: ArchiveInput): string {
	const { template, values } = input;
	const result = archiveResult(input);
	const ids = input.issues.filter((issue) => issue.id !== null).map((issue) => issue.id as number);
	const templateLink = `[[${input.templatePath.replace(/\.md$/, "")}]]`;

	const lines: string[] = [
		"---",
		`result: ${result}`,
		`registered_at: ${yamlString(formatDateTime(input.at))}`,
		`template: ${yamlString(templateLink)}`,
		`project: ${yamlString(input.projectName)}`,
		`issues: [${ids.join(", ")}]`,
		"---",
		`# ${renderText(template.issues[0]?.subject ?? "", values) || "(題名なし)"}`,
		"",
		`- 結果: ${result}`,
		`- 日時: ${formatDateTime(input.at)}`,
		`- テンプレート: ${templateLink}`,
		`- 登録先: ${input.projectName}`,
	];
	if (input.error) {
		lines.push("", "## エラー", "", fence(input.error));
	}

	if (template.vars.length > 0) {
		lines.push("", "## 入力値", "");
		for (const v of template.vars) {
			const value = (values[v.name] ?? "").trim();
			if (value.includes("\n")) lines.push(`- ${v.name}:`, "", fence(value), "");
			else lines.push(`- ${v.name}: ${value || "(未入力)"}`);
		}
	}

	template.issues.forEach((issue, index) => {
		const created = input.issues[index];
		const label = template.issues.length === 1 ? "チケット" : index === 0 ? "親チケット" : `子チケット${index}`;
		const status = created?.id != null ? `#${created.id} 登録済み${created.url ? ` (${created.url})` : ""}` : "未登録";
		lines.push("", `## ${label}: ${renderText(issue.subject, values)}`, "", `- 状態: ${status}`);
		for (const key of ISSUE_FIELDS) {
			const value = renderText(issue.fields[key] ?? "", values);
			if (value) lines.push(`- ${FIELD_LABELS[key]}: ${value}`);
		}
		for (const [name, raw] of Object.entries(issue.customFields)) {
			const value = renderText(raw, values);
			if (value) lines.push(`- ${name}: ${value}`);
		}
		const description = renderText(issue.description, values);
		if (description) lines.push("", "説明:", "", fence(description));
	});

	return lines.join("\n") + "\n";
}
