/** Redmine REST API のレスポンス型(利用するフィールドのみ定義) */

export interface RedmineNamedRef {
	id: number;
	name: string;
}

export interface RedmineCustomField {
	id: number;
	name: string;
	value: string | string[] | null;
}

export interface RedmineIssue {
	id: number;
	subject: string;
	description?: string;
	project: RedmineNamedRef;
	tracker: RedmineNamedRef;
	status: RedmineNamedRef;
	priority?: RedmineNamedRef;
	assigned_to?: RedmineNamedRef;
	fixed_version?: RedmineNamedRef;
	parent?: { id: number };
	/** include=children 付きで取得したときのみ入る直下の子チケット */
	children?: { id: number; subject?: string }[];
	start_date?: string; // "YYYY-MM-DD"
	due_date?: string; // "YYYY-MM-DD"
	done_ratio: number; // 0-100
	custom_fields?: RedmineCustomField[];
	created_on: string; // ISO 8601
	updated_on: string; // ISO 8601 — 将来の更新対応(楽観ロック)で使用
	closed_on?: string;
}

export interface RedmineIssuesResponse {
	issues: RedmineIssue[];
	total_count: number;
	offset: number;
	limit: number;
}

export interface RedmineProject {
	id: number;
	name: string;
	identifier: string;
	/** include=trackers 付きで取得したときのみ入る */
	trackers?: RedmineNamedRef[];
}

export interface RedmineVersion {
	id: number;
	name: string;
	/** "open" | "locked" | "closed" */
	status: string;
}

/** POST /issues.json の登録ペイロード */
export interface RedmineIssueCreate {
	project_id: number;
	subject: string;
	description?: string;
	tracker_id?: number;
	parent_issue_id?: number;
	assigned_to_id?: number;
	fixed_version_id?: number;
	start_date?: string;
	due_date?: string;
	done_ratio?: number;
	/** 複数選択のフィールドは配列で送る */
	custom_fields?: { id: number; value: string | string[] }[];
}

/** チケットのカスタムフィールドの定義(テンプレートの cf_名前 の解決用) */
export interface IssueCustomFieldDef {
	id: number;
	name: string;
	/** 形式(list / user など)。管理者APIで取れたときだけ */
	format?: string;
	/** 選択肢。管理者APIで取れたときだけ */
	possibleValues?: string[];
	/** 最近のチケットで実際に入っていた値(形式が分からないときの推定用) */
	seenValues: string[];
}

export interface RedmineProjectsResponse {
	projects: RedmineProject[];
	total_count: number;
	offset: number;
	limit: number;
}

export interface RedmineIssueStatus {
	id: number;
	name: string;
	is_closed: boolean;
}

export interface RedmineIssueStatusesResponse {
	issue_statuses: RedmineIssueStatus[];
}

export interface RedmineMembership {
	id: number;
	user?: RedmineNamedRef;
	group?: RedmineNamedRef;
}

export interface RedmineMembershipsResponse {
	memberships: RedmineMembership[];
	total_count: number;
	offset: number;
	limit: number;
}

/** PUT /issues/:id.json の更新ペイロード(変更するフィールドのみ設定) */
export interface RedmineIssueUpdate {
	status_id?: number;
	/** 空文字で未割当にする */
	assigned_to_id?: number | "";
	/** 空文字で日付をクリアする */
	start_date?: string;
	due_date?: string;
	done_ratio?: number;
	custom_fields?: { id: number; value: string }[];
}

export interface RedmineQuery {
	id: number;
	name: string;
	is_public: boolean;
	/** プロジェクトスコープのクエリのみ設定される */
	project_id?: number | null;
}

export interface RedmineQueriesResponse {
	queries: RedmineQuery[];
	total_count: number;
	offset: number;
	limit: number;
}
