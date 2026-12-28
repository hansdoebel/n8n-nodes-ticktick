import type {
	IDataObject,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
} from "n8n-workflow";
import { NodeConnectionTypes, NodeOperationError } from "n8n-workflow";

import {
	getAuthenticationType,
	tickTickApiRequest,
	tickTickApiRequestV2,
} from "./helpers/apiRequest";
import { ENDPOINTS } from "./helpers/constants";
import { withRetry } from "./helpers/retry";
import { testTickTickSessionApi } from "./helpers/credentialTest";
import {
	getProjects,
	searchAssigneesForSelectedProjects,
	searchProjects as searchProjectsHelper,
} from "./helpers/loadOptions";
import type { Task, TaskAssignee } from "./helpers/types";

interface PollStaticData extends IDataObject {
	lastCreatedTime?: string;
	/** IDs of the emitted tasks whose createdTime equals lastCreatedTime. */
	idsAtLastCreatedTime?: string[];
}

const INBOX_PROJECT_ID = "inbox";

interface ProjectListItem {
	id: string;
	name?: string;
	closed?: boolean;
}

interface ProjectDataResponse {
	tasks?: Task[];
}

function extractFixedCollectionIds(
	raw: unknown,
	itemKey: string,
): string[] {
	const items =
		(raw as { [k: string]: Array<{ value?: unknown }> } | undefined)?.[
			itemKey
		] ?? [];
	return items
		.map((row) => {
			const v = row?.value;
			if (v && typeof v === "object") {
				return String((v as { value?: unknown }).value ?? "");
			}
			return v !== undefined && v !== null ? String(v) : "";
		})
		.filter((id) => id.length > 0);
}

function extractAssigneeId(assignee: Task["assignee"]): string | undefined {
	if (assignee === undefined || assignee === null) return undefined;
	if (typeof assignee === "object") {
		const id = (assignee as TaskAssignee).userId;
		return id !== undefined && id !== null ? String(id) : undefined;
	}
	return String(assignee);
}

const MAX_EMITTED_PER_POLL = 500;

async function fetchTasksV1(
	context: IPollFunctions,
	projectIds: string[],
): Promise<Task[]> {
	let projectsToScan = projectIds;
	if (projectsToScan.length === 0) {
		const projects = (await withRetry(() =>
			tickTickApiRequest.call(context, "GET", ENDPOINTS.OPEN_V1_PROJECT)
		)) as ProjectListItem[];
		// The project list of the Open API does not contain the Inbox.
		projectsToScan = [
			INBOX_PROJECT_ID,
			...(projects ?? [])
				.filter((p) => p && p.id && !p.closed)
				.map((p) => p.id),
		];
	}

	const tasks: Task[] = [];
	const seen = new Set<string>();
	for (const pid of projectsToScan) {
		const data = (await withRetry(() =>
			tickTickApiRequest.call(
				context,
				"GET",
				ENDPOINTS.OPEN_V1_PROJECT_DATA(pid),
			)
		)) as ProjectDataResponse;
		for (const task of Array.isArray(data?.tasks) ? data.tasks : []) {
			if (task?.id && seen.has(task.id)) continue;
			if (task?.id) seen.add(task.id);
			tasks.push(task);
		}
	}
	return tasks;
}

async function fetchTasksV2(context: IPollFunctions): Promise<Task[]> {
	const response = (await withRetry(() =>
		tickTickApiRequestV2.call(context, "GET", ENDPOINTS.SYNC)
	)) as { syncTaskBean?: { update?: Task[]; add?: Task[] } };

	const bean = response?.syncTaskBean;
	const tasks: Task[] = [];
	if (Array.isArray(bean?.update)) tasks.push(...(bean!.update as Task[]));
	if (Array.isArray(bean?.add)) tasks.push(...(bean!.add as Task[]));
	return tasks;
}

export class TickTickTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: "TickTick Trigger",
		name: "tickTickTrigger",
		icon: "file:../../icons/ticktick.svg",
		group: ["trigger"],
		version: 1,
		description:
			"Polls TickTick for newly created tasks, optionally filtered by project or assignee",
		subtitle: '={{ $parameter["event"] }}',
		defaults: {
			name: "TickTick Trigger",
		},
		credentials: [
			{
				name: "tickTickTokenApi",
				required: true,
				displayOptions: {
					show: { authentication: ["tickTickTokenApi"] },
				},
			},
			{
				name: "tickTickOAuth2Api",
				required: true,
				displayOptions: {
					show: { authentication: ["tickTickOAuth2Api"] },
				},
			},
			{
				name: "tickTickSessionApi",
				required: true,
				testedBy: "tickTickSessionApiTest",
				displayOptions: {
					show: { authentication: ["tickTickSessionApi"] },
				},
			},
		],
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		properties: [
			{
				displayName: "Authentication",
				name: "authentication",
				type: "options",
				options: [
					{ name: "Access Token (V1 API)", value: "tickTickTokenApi" },
					{ name: "Email/Password (V2 API)", value: "tickTickSessionApi" },
					{ name: "OAuth2 (V1 API)", value: "tickTickOAuth2Api" },
				],
				default: "tickTickTokenApi",
			},
			{
				displayName: "Event",
				name: "event",
				type: "options",
				noDataExpression: true,
				default: "taskCreated",
				options: [
					{
						name: "Task Created",
						value: "taskCreated",
						description: "Trigger when new tasks are created",
					},
				],
			},
			{
				displayName: "Options",
				name: "options",
				type: "collection",
				default: {},
				placeholder: "Add option",
				options: [
					{
						displayName: "Projects",
						name: "projectIds",
						type: "fixedCollection",
						typeOptions: { multipleValues: true },
						default: {},
						placeholder: "Add Project",
						description:
							"Only emit tasks created in these projects. Leave empty to monitor all projects.",
						options: [
							{
								name: "project",
								displayName: "Project",
								values: [
									{
										displayName: "Project",
										name: "value",
										type: "resourceLocator",
										default: { mode: "list", value: "" },
										modes: [
											{
												displayName: "From List",
												name: "list",
												type: "list",
												typeOptions: {
													searchListMethod: "searchProjects",
													searchable: true,
													searchFilterRequired: false,
												},
											},
											{
												displayName: "By ID",
												name: "id",
												type: "string",
												placeholder: "e.g. 5f9b3a4c8d2e1f0012345678",
											},
										],
									},
								],
							},
						],
					},
					{
						displayName: "Assignees",
						name: "assigneeIds",
						type: "fixedCollection",
						typeOptions: { multipleValues: true },
						default: {},
						placeholder: "Add Assignee",
						description:
							"Only emit tasks assigned to these users. Leave empty for any assignee. The dropdown only populates for shared projects when using V2 (Email/Password) authentication and at least one project is selected above.",
						options: [
							{
								name: "assignee",
								displayName: "Assignee",
								values: [
									{
										displayName: "Assignee",
										name: "value",
										type: "resourceLocator",
										default: { mode: "list", value: "" },
										modes: [
											{
												displayName: "From List",
												name: "list",
												type: "list",
												typeOptions: {
													searchListMethod:
														"searchAssigneesForSelectedProjects",
													searchable: true,
													searchFilterRequired: false,
												},
											},
											{
												displayName: "By ID",
												name: "id",
												type: "string",
												placeholder: "e.g. 123456789",
											},
										],
									},
								],
							},
						],
					},
				],
			},
		],
	};

	methods = {
		loadOptions: {
			getProjects,
		},
		listSearch: {
			async searchProjects(
				this: ILoadOptionsFunctions,
				filter?: string,
			) {
				return { results: await searchProjectsHelper.call(this, filter) };
			},
			async searchAssigneesForSelectedProjects(
				this: ILoadOptionsFunctions,
				filter?: string,
			) {
				return {
					results: await searchAssigneesForSelectedProjects.call(this, filter),
				};
			},
		},
		credentialTest: {
			tickTickSessionApiTest: testTickTickSessionApi,
		},
	};

	async poll(
		this: IPollFunctions,
	): Promise<INodeExecutionData[][] | null> {
		const event = this.getNodeParameter("event") as string;
		if (event !== "taskCreated") {
			throw new NodeOperationError(
				this.getNode(),
				`Unsupported event: ${event}`,
			);
		}

		const options = this.getNodeParameter("options", {}) as {
			projectIds?: unknown;
			assigneeIds?: unknown;
		};
		const projectIds = extractFixedCollectionIds(options.projectIds, "project");
		const assigneeIds = extractFixedCollectionIds(
			options.assigneeIds,
			"assignee",
		);
		const isManual = this.getMode() === "manual";

		const authType = getAuthenticationType(this);
		const useV2 = authType === "tickTickSessionApi";

		let tasks = useV2
			? await fetchTasksV2(this)
			: await fetchTasksV1(this, projectIds);

		if (useV2 && projectIds.length > 0) {
			const allowed = new Set(projectIds);
			tasks = tasks.filter((t) => allowed.has(t.projectId));
		}

		if (assigneeIds.length > 0) {
			const allowed = new Set(assigneeIds);
			tasks = tasks.filter((t) => {
				const id = extractAssigneeId(t.assignee);
				return id !== undefined && allowed.has(id);
			});
		}

		tasks = tasks.filter((t) => typeof t.createdTime === "string");

		tasks.sort((a, b) =>
			(a.createdTime as string).localeCompare(b.createdTime as string)
		);

		if (isManual) {
			return tasks.length > 0
				? [this.helpers.returnJsonArray(tasks.slice(-1))]
				: null;
		}

		const staticData = this.getWorkflowStaticData("node") as PollStaticData;
		const lastCreatedTime = staticData.lastCreatedTime;

		const remember = (seenTasks: Task[]) => {
			const last = seenTasks[seenTasks.length - 1].createdTime as string;
			const previous = last === staticData.lastCreatedTime
				? staticData.idsAtLastCreatedTime ?? []
				: [];
			staticData.lastCreatedTime = last;
			staticData.idsAtLastCreatedTime = [
				...new Set([
					...previous,
					...seenTasks.filter((t) => t.createdTime === last).map((t) => t.id),
				]),
			];
		};

		if (!lastCreatedTime) {
			if (tasks.length > 0) remember(tasks);
			return null;
		}

		// createdTime has a resolution of one second. A task created in the same
		// second as the last emitted task is new when its ID was not emitted yet.
		// State from older versions has no ID list: then all tasks of that second
		// count as emitted.
		const knownIds = staticData.idsAtLastCreatedTime;
		const emitted = tasks
			.filter((t) => {
				const created = t.createdTime as string;
				return created > lastCreatedTime ||
					(created === lastCreatedTime &&
						knownIds !== undefined &&
						!knownIds.includes(t.id));
			})
			.slice(0, MAX_EMITTED_PER_POLL);

		if (emitted.length === 0) return null;

		remember(emitted);
		return [this.helpers.returnJsonArray(emitted)];
	}
}
