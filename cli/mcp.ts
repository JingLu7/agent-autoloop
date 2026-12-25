// `agent-autoloop mcp`: the hub's doors as MCP tools over stdio, using the keys already in this machine's config.json.
import { readConfig } from "../host/config.ts";
import { eachLine } from "../host/lines.ts";
import { versionName } from "../host/version.ts";
import { hubClient, type Hub } from "../protocol/client.ts";
import { readRuns } from "./runs.ts";

const positive = { type: "integer", minimum: 1 };
const string = { type: "string", minLength: 1 };
const objectOutputSchema = { type: "object" } as const;
type OutputKind = "object" | "text";
type ObjectOutput = Record<string, unknown>;
type ToolResult = {
  content: [{ type: "text"; text: string }];
  structuredContent?: ObjectOutput;
};

function toolResult(kind: OutputKind, result: unknown): ToolResult {
  const text = JSON.stringify(result);
  if (text === undefined) throw new Error("中台返回的工具结果不是 JSON");
  const content: ToolResult["content"] = [{ type: "text", text }];
  if (kind === "text") return { content };
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("中台返回的工具结果不是 JSON 对象");
  }
  return { content, structuredContent: result as ObjectOutput };
}

const specs = [
  [
    "status",
    "查看现在的事项和卡片；before 写上一页的 nextBefore，往前翻更早的轮次",
    { before: positive },
    [],
    "object",
  ],
  [
    "runs",
    "列出已结束的轮次；可按 rule 只看一条规则，before 写上一页的游标",
    { rule: string, before: positive },
    [],
    "object",
  ],
  ["why", "查看一轮的事件、规则和结果", { run: positive }, ["run"], "text"],
  [
    "answer",
    "回答卡片；选项从 0 开始，也可以写自己的答案",
    { card: positive, choice: { type: "integer", minimum: 0 }, text: string },
    ["card"],
    "object",
  ],
  ["resolve", "将卡片结案，写明已核实的结果", { card: positive, reason: string }, ["card", "reason"], "object"],
  ["stop", "停止一轮", { run: positive }, ["run"], "object"],
  [
    "emit",
    "用本机来源发送事件；相同编号只记一次",
    { id: string, type: string, subject: string, summary: string, detail: string, link: string },
    ["id", "type"],
    "object",
  ],
  ["tell", "用本机来源发送通知；相同编号只发一次", { key: string, text: string }, ["key", "text"], "object"],
  [
    "pause",
    "暂停一条规则：到点不跑、来事件不接也不排队；跳过的事件不会自动补，手动恢复时会列出，之后可以 replay",
    { rule: string, reason: string, until: string },
    ["rule"],
    "object",
  ],
  [
    "resume",
    "恢复一条暂停的规则，结果里列出暂停期间跳过的事件（paused.skipped）",
    { rule: string },
    ["rule"],
    "object",
  ],
  [
    "replay",
    "补跑一条规则从 since 起暂停时跳过的事件，每条只补一次；since 用恢复结果里的 paused.since",
    { rule: string, since: string },
    ["rule", "since"],
    "object",
  ],
  ["run", "立即运行一条规则一轮", { rule: string, subject: string, reason: string }, ["rule"], "object"],
] as const;

const usesSourceKey = (name: string) => ["emit", "tell"].includes(name);

function toolsFor(config: ReturnType<typeof readConfig>) {
  return specs
    .filter(([name]) => (usesSourceKey(name) ? config.source : config.owner))
    .map(([name, description, properties, required, output]) => ({
      name,
      description,
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      ...(output === "object" && { outputSchema: objectOutputSchema }),
      annotations: { readOnlyHint: ["status", "runs", "why"].includes(name), destructiveHint: name === "stop" },
    }));
}
type Tool = ReturnType<typeof toolsFor>[number];

function validArguments(tool: Tool, args: any) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  if (!tool.inputSchema.required.every((key) => Object.hasOwn(args, key))) return false;
  const properties = tool.inputSchema.properties as Record<string, any>;
  const fits = ([key, value]: [string, unknown]) => {
    if (!Object.hasOwn(properties, key)) return false;
    const schema = properties[key];
    if (schema.type === "integer") return Number.isSafeInteger(value) && (value as number) >= schema.minimum;
    return typeof value === "string" && value.trim().length > 0;
  };
  if (!Object.entries(args).every(fits)) return false;
  return tool.name !== "answer" || (args.choice !== undefined) !== (args.text !== undefined);
}

function callTool(hub: Hub, name: Tool["name"], args: any) {
  switch (name) {
    case "status":
      return hub.state(args.before);
    case "runs":
      return readRuns(hub, args.rule, args.before).then(({ runs, more }) => ({ runs, before: more }));
    case "why":
      return hub.why(args.run);
    case "answer": {
      const { card, ...answer } = args;
      return hub.answer(card, answer);
    }
    case "resolve":
      return hub.resolve(args.card, args.reason);
    case "stop":
      return hub.cancel(args.run);
    case "emit":
      return hub.event(args);
    case "tell":
      return hub.tell(args);
    case "pause":
      return hub.pause(args.rule, {
        ...(args.reason !== undefined && { reason: args.reason }),
        ...(args.until !== undefined && { until: args.until }),
      });
    case "resume":
      return hub.resume(args.rule);
    case "replay":
      return hub.replay(args.rule, { since: args.since });
    case "run":
      return hub.run(args.rule, {
        ...(args.subject !== undefined && { subject: args.subject }),
        ...(args.reason !== undefined && { reason: args.reason }),
      });
  }
}

export async function mcp() {
  const config = readConfig();
  const tools = toolsFor(config);
  const pending = new Map<unknown, AbortController>();
  const reply = (id: unknown, body: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  const refuse = (id: unknown, code: number, message: string) => reply(id, { error: { code, message } });

  async function answerCall(id: unknown, params: any, signal: AbortSignal) {
    const tool = tools.find((tool) => tool.name === params?.name);
    const args = params?.arguments ?? {};
    if (!tool || !validArguments(tool, args)) return refuse(id, -32602, "工具名或参数不正确");
    const hub = hubClient(config.url, usesSourceKey(tool.name) ? config.source!.key : config.owner!, { signal });
    try {
      const result = await callTool(hub, tool.name, args);
      if (signal.aborted) return;
      reply(id, { result: toolResult(tool.outputSchema ? "object" : "text", result) });
    } catch (error) {
      if (signal.aborted) return;
      reply(id, { result: { isError: true, content: [{ type: "text", text: (error as Error).message }] } });
    }
  }

  eachLine(process.stdin, (line) => {
    let request: any;
    try {
      request = JSON.parse(line);
    } catch {
      return refuse(null, -32700, "不是 JSON");
    }
    if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return refuse(request?.id ?? null, -32600, "请求格式不正确");
    }
    const { id, method, params } = request;
    if (id !== undefined && id !== null && typeof id !== "string" && !Number.isSafeInteger(id)) {
      return refuse(null, -32600, "请求编号不正确");
    }
    if (method === "notifications/cancelled") {
      if (id !== undefined) return refuse(id, -32600, "取消要作为通知发送");
      pending.get(params?.requestId)?.abort();
      return;
    }
    if (id === undefined) return;
    if (method === "initialize") {
      const serverInfo = { name: "agent-autoloop", version: versionName() };
      reply(id, { result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo } });
    } else if (method === "ping") reply(id, { result: {} });
    else if (method === "tools/list") reply(id, { result: { tools } });
    // Each answers by itself, however long it takes: a client's ping has to get through meanwhile.
    else if (method === "tools/call") {
      if (pending.has(id)) return;
      const controller = new AbortController();
      pending.set(id, controller);
      void answerCall(id, params, controller.signal).finally(() => {
        if (pending.get(id) === controller) pending.delete(id);
      });
    } else refuse(id, -32601, "没有这个方法");
  });
}
