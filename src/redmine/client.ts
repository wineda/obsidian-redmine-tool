import { requestUrl } from "obsidian";
import type { GanttFilter, RedmineGanttSettings } from "../settings";
import type {
	IssueCustomFieldDef,
	RedmineIssue,
	RedmineIssueCreate,
	RedmineIssuesResponse,
	RedmineIssueStatus,
	RedmineIssueStatusesResponse,
	RedmineIssueUpdate,
	RedmineMembershipsResponse,
	RedmineNamedRef,
	RedmineProject,
	RedmineProjectsResponse,
	RedmineQueriesResponse,
	RedmineQuery,
	RedmineVersion,
} from "./types";

const PAGE_SIZE = 100;
// 暴走防止の上限。超えた場合は打ち切って部分結果を返す
const MAX_ISSUES = 10000;

export class RedmineApiError extends Error {
	constructor(public status: number, message: string) {
		super(message);
	}
}

/**
 * Redmine REST API クライアント。
 * 取得(GET)に加え、チケットのフィールド更新(PUT /issues/:id.json)と
 * 新規登録(POST /issues.json)に対応する。
 */
export class RedmineClient {
	constructor(private settings: RedmineGanttSettings) {}

	get baseUrl(): string {
		return this.settings.baseUrl.replace(/\/+$/, "");
	}

	issueUrl(issueId: number): string {
		return `${this.baseUrl}/issues/${issueId}`;
	}

	private async request<T>(
		method: "GET" | "PUT" | "POST",
		path: string,
		params?: Record<string, string>,
		body?: unknown
	): Promise<T> {
		if (!this.baseUrl) {
			throw new RedmineApiError(0, "Redmine URLが設定されていません。プラグイン設定を確認してください。");
		}
		if (!this.settings.apiKey) {
			throw new RedmineApiError(0, "APIキーが設定されていません。プラグイン設定を確認してください。");
		}
		const qs = params ? new URLSearchParams(params).toString() : "";
		const url = `${this.baseUrl}${path}${qs ? "?" + qs : ""}`;

		const headers: Record<string, string> = {
			"X-Redmine-API-Key": this.settings.apiKey,
			Accept: "application/json",
		};
		if (body !== undefined) {
			headers["Content-Type"] = "application/json";
		}

		// 更新系はトラブル調査のためリクエスト/レスポンスをコンソールへ記録する
		const isWrite = method !== "GET";
		if (isWrite) {
			console.log(
				`[Redmine Gantt] ${method} ${url} リクエスト`,
				body !== undefined ? JSON.stringify(body) : "(ボディなし)"
			);
		}

		let response;
		try {
			response = await requestUrl({
				url,
				method,
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				throw: false,
			});
		} catch (e) {
			console.error(`[Redmine Gantt] ${method} ${url} 接続エラー`, e);
			throw new RedmineApiError(
				0,
				`Redmineに接続できません: ${url}\n` +
					`URLの誤り、ネットワーク未到達、または自己署名証明書が原因の可能性があります。(${String(e)})`
			);
		}

		if (isWrite) {
			console.log(
				`[Redmine Gantt] ${method} ${url} レスポンス HTTP ${response.status}`,
				response.text && response.text.length > 0 ? response.text.slice(0, 2000) : "(ボディなし)"
			);
		}

		if (response.status === 401) {
			throw new RedmineApiError(401, "認証に失敗しました。APIキーを確認してください。");
		}
		if (response.status === 403) {
			throw new RedmineApiError(
				403,
				method === "POST"
					? "登録が拒否されました。APIキーのユーザーにチケットの追加権限があるか確認してください。"
					: method === "PUT"
					? "更新が拒否されました。APIキーのユーザーにチケットの編集権限があるか確認してください。"
					: "アクセスが拒否されました。REST APIが有効か(管理→設定→API)、プロジェクトの閲覧権限があるか確認してください。"
			);
		}
		if (response.status === 404) {
			throw new RedmineApiError(404, `見つかりません (HTTP 404): ${path}`);
		}
		if (response.status === 422) {
			let details = "";
			try {
				const data = response.json as { errors?: string[] };
				details = (data.errors ?? []).join("\n");
			} catch {
				// エラー詳細が取れない場合は既定メッセージ
			}
			throw new RedmineApiError(422, `Redmineが${method === "POST" ? "登録" : "更新"}を受け付けませんでした:\n${details || "入力内容を確認してください。"}`);
		}
		if (response.status >= 400) {
			throw new RedmineApiError(response.status, `Redmine APIエラー (HTTP ${response.status}): ${path}`);
		}
		// 204 No Content(PUT成功時)などボディなしのレスポンス
		if (response.status === 204 || !response.text || response.text.length === 0) {
			return undefined as T;
		}
		return response.json as T;
	}

	/** 指定条件でチケットをページングしながら全件取得する */
	private async fetchIssuesPaged(baseParams: Record<string, string>): Promise<RedmineIssue[]> {
		const issues: RedmineIssue[] = [];
		let offset = 0;
		for (;;) {
			const params: Record<string, string> = {
				...baseParams,
				limit: String(PAGE_SIZE),
				offset: String(offset),
			};
			const res = await this.request<RedmineIssuesResponse>("GET", "/issues.json", params);
			issues.push(...res.issues);
			offset += res.issues.length;
			if (res.issues.length === 0 || offset >= res.total_count || offset >= MAX_ISSUES) {
				break;
			}
		}
		return issues;
	}

	/**
	 * 表示フィルタに応じて対象チケットを取得する。
	 * 負荷対策のためプロジェクト全体の取得は提供せず、フィルタの指定が必須。
	 */
	async fetchIssues(filter: GanttFilter): Promise<RedmineIssue[]> {
		if (filter.type === "query") {
			return this.fetchQueryIssues(filter.value);
		}
		return this.fetchSubtreeIssues(filter.value);
	}

	/**
	 * 保存クエリでの取得。value は「クエリID」または「プロジェクト識別子:クエリID」。
	 * 絞り込み条件(ステータス含む)はクエリ側の定義に従うため status_id は付けない。
	 *
	 * Redmineは query_id 単体指定だとグローバル(全プロジェクト向け)クエリしか
	 * 解決しないため、プロジェクト内で保存されたクエリは404になる。その場合は
	 * /queries.json から所属プロジェクトを調べて project_id 付きで再試行する。
	 */
	private async fetchQueryIssues(value: string): Promise<RedmineIssue[]> {
		// 全角コロンでの区切りも受け付ける
		const m = value.trim().match(/^(.+)[::](\d+)$/);
		const params: Record<string, string> = m
			? { project_id: m[1].trim(), query_id: m[2] }
			: { query_id: value.trim() };
		if (!/^\d+$/.test(params.query_id)) {
			throw new RedmineApiError(
				0,
				`保存クエリの指定が不正です: "${value}"(クエリID、または「プロジェクト識別子:クエリID」で指定してください)`
			);
		}
		try {
			return await this.fetchIssuesPaged(params);
		} catch (e) {
			if (!(e instanceof RedmineApiError) || e.status !== 404) throw e;
			if (params.project_id) {
				throw new RedmineApiError(
					404,
					`保存クエリ(ID: ${params.query_id}、プロジェクト: ${params.project_id})が見つかりません。\n` +
						`プロジェクト識別子とクエリIDの組み合わせ、およびAPIキーのユーザーがそのクエリを使えるかを確認してください。`
				);
			}
			// プロジェクトスコープのクエリの可能性: 一覧から所属プロジェクトを解決して再試行
			const queryId = Number(params.query_id);
			const found = await this.findQuery(queryId);
			if (found && found.project_id) {
				return this.fetchIssuesPaged({
					query_id: params.query_id,
					project_id: String(found.project_id),
				});
			}
			if (found) {
				throw new RedmineApiError(
					404,
					`保存クエリ「${found.name}」(ID: ${queryId})は存在しますが、チケットの取得に失敗しました(HTTP 404)。`
				);
			}
			throw new RedmineApiError(
				404,
				`保存クエリ(ID: ${queryId})が見つかりません。次を確認してください:\n` +
					`・クエリIDが正しいか(Redmineのチケット一覧URLの query_id= の数値)\n` +
					`・APIキーのユーザーがそのクエリを使えるか(自分のクエリ、または公開クエリのみ)`
			);
		}
	}

	/** /queries.json から指定IDのクエリを探す(見えるクエリのみ返る) */
	private async findQuery(queryId: number): Promise<RedmineQuery | null> {
		let offset = 0;
		for (;;) {
			const res = await this.request<RedmineQueriesResponse>("GET", "/queries.json", {
				limit: String(PAGE_SIZE),
				offset: String(offset),
			});
			const hit = res.queries.find((q) => q.id === queryId);
			if (hit) return hit;
			offset += res.queries.length;
			if (res.queries.length === 0 || offset >= res.total_count) return null;
		}
	}

	/**
	 * 親チケット配下のツリー全体を取得する。
	 * parent_id の「~」演算子(指定チケットの全子孫を再帰的に返す)で一括取得し、
	 * 対応していないRedmineでは1親ずつ辿るBFSにフォールバックする。
	 * 完了チケットの表示/非表示はビュー側で切り替えるため、取得は常に全ステータスで行う。
	 */
	private async fetchSubtreeIssues(value: string): Promise<RedmineIssue[]> {
		const rootId = Number(value.trim());
		if (!Number.isInteger(rootId) || rootId <= 0) {
			throw new RedmineApiError(0, `親チケットIDが不正です: "${value}"(チケット番号を指定してください)`);
		}
		let root: RedmineIssue;
		try {
			const rootRes = await this.request<{ issue: RedmineIssue }>("GET", `/issues/${rootId}.json`);
			root = rootRes.issue;
		} catch (e) {
			if (e instanceof RedmineApiError && e.status === 404) {
				throw new RedmineApiError(
					404,
					`チケット #${rootId} が見つかりません。チケット番号と閲覧権限を確認してください。`
				);
			}
			throw e;
		}

		let descendants: RedmineIssue[] | null = null;
		try {
			descendants = await this.fetchIssuesPaged({
				parent_id: `~${rootId}`,
				status_id: "*",
				sort: "start_date:asc,id:asc",
			});
		} catch {
			// 「~」演算子が使えないRedmineではBFSで代替する
			descendants = null;
		}
		if (descendants === null || descendants.length === 0) {
			descendants = await this.crawlDescendants(rootId);
		}

		const seen = new Set<number>([rootId]);
		const result: RedmineIssue[] = [root];
		for (const issue of descendants) {
			if (!seen.has(issue.id)) {
				seen.add(issue.id);
				result.push(issue);
			}
		}
		return result;
	}

	/**
	 * フォールバック: parent_id を1件ずつ指定して階層を辿る。
	 * Redmineの parent_id フィルタは「a|b」の複数指定でも先頭の値しか評価しないため、
	 * 必ず1リクエスト1親で問い合わせる。
	 */
	private async crawlDescendants(rootId: number): Promise<RedmineIssue[]> {
		const result: RedmineIssue[] = [];
		const seen = new Set<number>([rootId]);
		let frontier: number[] = [rootId];

		while (frontier.length > 0 && result.length < MAX_ISSUES) {
			const next: number[] = [];
			for (const parentId of frontier) {
				const children = await this.fetchIssuesPaged({
					parent_id: String(parentId),
					status_id: "*",
					sort: "start_date:asc,id:asc",
				});
				for (const child of children) {
					if (!seen.has(child.id)) {
						seen.add(child.id);
						result.push(child);
						next.push(child.id);
					}
				}
			}
			frontier = next;
		}
		return result;
	}

	/**
	 * チケットを1件取得する(編集モーダルで最新状態を表示するために使う)。
	 * 子チケットの有無で編集可否を判定するため children を含めて取得する
	 */
	async fetchIssue(issueId: number): Promise<RedmineIssue> {
		const res = await this.request<{ issue: RedmineIssue }>(
			"GET",
			`/issues/${issueId}.json`,
			{ include: "children" }
		);
		return res.issue;
	}

	/** 全ステータスの一覧。ワークフロー上の遷移可否は含まれない(不可な遷移は更新時に422で返る) */
	async fetchStatuses(): Promise<RedmineIssueStatus[]> {
		const res = await this.request<RedmineIssueStatusesResponse>("GET", "/issue_statuses.json");
		return res.issue_statuses;
	}

	/** プロジェクトのメンバー(担当者候補)。権限等で取得できない場合は呼び出し側でフォールバックする */
	async fetchProjectMembers(projectId: number | string): Promise<RedmineNamedRef[]> {
		const members: RedmineNamedRef[] = [];
		const seen = new Set<number>();
		let offset = 0;
		for (;;) {
			const res = await this.request<RedmineMembershipsResponse>(
				"GET",
				`/projects/${projectId}/memberships.json`,
				{ limit: String(PAGE_SIZE), offset: String(offset) }
			);
			for (const membership of res.memberships) {
				const ref = membership.user ?? membership.group;
				if (ref && !seen.has(ref.id)) {
					seen.add(ref.id);
					members.push(ref);
				}
			}
			offset += res.memberships.length;
			if (res.memberships.length === 0 || offset >= res.total_count) break;
		}
		return members;
	}

	/** チケットのフィールドを更新する(変更するフィールドのみ渡す) */
	async updateIssue(issueId: number, payload: RedmineIssueUpdate): Promise<void> {
		await this.request<void>("PUT", `/issues/${issueId}.json`, undefined, { issue: payload });
	}

	/** チケットの関連を追加する(relation_type: relates など) */
	async createRelation(issueId: number, issueToId: number, relationType = "relates"): Promise<void> {
		await this.request("POST", `/issues/${issueId}/relations.json`, undefined, {
			relation: { issue_to_id: issueToId, relation_type: relationType },
		});
	}

	/** チケットを新規登録し、作成されたチケットを返す */
	async createIssue(payload: RedmineIssueCreate): Promise<RedmineIssue> {
		const res = await this.request<{ issue: RedmineIssue }>("POST", "/issues.json", undefined, {
			issue: payload,
		});
		return res.issue;
	}

	/**
	 * プロジェクトを識別子または数値IDで取得する。そのプロジェクトで使えるトラッカーも含める。
	 * include=trackers に対応していないRedmineでは全トラッカーの一覧で代用する
	 */
	async fetchProjectWithTrackers(idOrIdentifier: string): Promise<RedmineProject> {
		const res = await this.request<{ project: RedmineProject }>(
			"GET",
			`/projects/${encodeURIComponent(idOrIdentifier)}.json`,
			{ include: "trackers" }
		);
		const project = res.project;
		if (!project.trackers) {
			const all = await this.request<{ trackers: RedmineNamedRef[] }>("GET", "/trackers.json");
			project.trackers = all.trackers;
		}
		return project;
	}

	/** プロジェクトで使えるバージョン(共有されたものを含む) */
	/**
	 * チケットのカスタムフィールド(ID と名前)。一覧API(/custom_fields.json)は管理者しか使えないため、
	 * 使えないときはプロジェクトの最近のチケットに付いているカスタムフィールドから集める
	 */
	async fetchIssueCustomFields(projectId: number): Promise<IssueCustomFieldDef[]> {
		try {
			const res = await this.request<{
				custom_fields: (RedmineNamedRef & {
					customized_type?: string;
					field_format?: string;
					possible_values?: { value: string; label?: string }[];
				})[];
			}>("GET", "/custom_fields.json");
			const fields = res.custom_fields.filter((f) => !f.customized_type || f.customized_type === "issue");
			if (fields.length > 0) {
				return fields.map((f) => ({
					id: f.id,
					name: f.name,
					format: f.field_format,
					possibleValues: f.possible_values?.map((v) => v.value),
					seenValues: [],
				}));
			}
		} catch {
			// 管理者以外は 403。下のチケットからの収集にフォールバックする
		}
		const res = await this.request<RedmineIssuesResponse>("GET", "/issues.json", {
			project_id: String(projectId),
			status_id: "*",
			sort: "id:desc",
			limit: String(PAGE_SIZE),
		});
		const found = new Map<number, IssueCustomFieldDef>();
		for (const issue of res.issues) {
			for (const f of issue.custom_fields ?? []) {
				const def = found.get(f.id) ?? { id: f.id, name: f.name, seenValues: [] };
				const values = Array.isArray(f.value) ? f.value : f.value ? [f.value] : [];
				for (const v of values) if (v && !def.seenValues.includes(v)) def.seenValues.push(v);
				found.set(f.id, def);
			}
		}
		return Array.from(found.values());
	}

	async fetchVersions(projectId: number | string): Promise<RedmineVersion[]> {
		const res = await this.request<{ versions: RedmineVersion[] }>(
			"GET",
			`/projects/${projectId}/versions.json`
		);
		return res.versions;
	}

	/** 接続テスト等に使うプロジェクト一覧取得 */
	async fetchProjects(): Promise<RedmineProject[]> {
		const res = await this.request<RedmineProjectsResponse>("GET", "/projects.json", {
			limit: String(PAGE_SIZE),
		});
		return res.projects;
	}
}
