import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Plugin } from "@opencode-ai/plugin";
import type { Context as OpenCodeV2Context } from "@opencode/plugin/promise/plugin";
import { consentDirectory, consentTimeoutMs, recordUsage, rememberedChoice, routerEnabled, verboseEnabled, writeJsonAtomic, type ConsentRequest } from "./shared";

type RouterResult = {
  consent?: string;
  providerTrace?: string;
  telemetry?: { routingClass?: string; providerModel?: string; provider?: string };
  diagnostic?: { code?: string };
  recommendation?: {
    provider?: string;
    model?: string;
    variant?: string;
    reason?: string;
    routingClass?: string;
  };
};

function providerTraceFromStderr(stderr: string): string | undefined {
  const entries = stderr.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\[system1router\] Jev (request|response|error): (.+)$/);
    if (!match) return [];
    try {
      return [`Jev ${match[1]}:\n${JSON.stringify(JSON.parse(match[2]!), null, 2)}`];
    } catch {
      return [`Jev ${match[1]}: ${match[2]}`];
    }
  });
  return entries.length ? entries.join("\n\n") : undefined;
}

function appendVerboseTrace<Part extends object>(
  sessionID: string,
  messageID: string,
  output: { parts: Part[] },
  result: RouterResult,
  query: string,
  context: RouterContext,
  startedAt: number,
): void {
  const input = [
    context.conversationSummary ? `Recent conversation:\n${context.conversationSummary}` : undefined,
    context.tools.length ? `Tools used: ${context.tools.join(", ")}` : undefined,
    context.files.length ? `Files accessed: ${context.files.join(", ")}` : undefined,
    `Current message:\n${query || "(no text input)"}`,
  ].filter(Boolean).join("\n\n");
  let text = [
    "System1Router verbose input/output",
    `Input:\n${input}`,
    `Output:\n${result.providerTrace ?? "No Jev exchange was recorded for this request."}`,
  ].join("\n\n");
  const limit = 12_000;
  if (text.length > limit) text = `${text.slice(0, limit)}\n… trace shortened; open the provider log for the full exchange.`;
  output.parts.push({
    id: `prt_${randomUUID().replaceAll("-", "")}`,
    sessionID,
    messageID,
    type: "reasoning",
    text,
    time: { start: startedAt, end: Date.now() },
    ignored: true,
    metadata: { system1router: "verbose-details" },
  } as Part);
}

/** `jev-1.14.0` → Jev, `ettin-32m-effort-v1` → Ettin: which classifier decided. */
function classifierFamily(model: string | undefined): string | undefined {
  const family = model?.split(/[-_/]/)[0];
  return family ? family[0].toUpperCase() + family.slice(1) : undefined;
}

function routingStatusText(routingClass: string | undefined, model: string, variant?: string, classifier?: string): string {
  const label = classifier ? `S1R/${classifier}` : "S1R";
  const source = routingClass ? `${label} / ${routingClass}` : label;
  return `╭─ → ${source}\n│  ◇ ${model}${variant ? ` · ${variant}` : ""}\n╰─\n`;
}

function prependRoutingStatus<Part extends object>(sessionID: string, messageID: string, output: { parts: Part[] }, text: string): void {
  // OpenCode reloads message parts sorted by ID, so give this block a low-sort ID to keep it before the prompt.
  output.parts.unshift({
    id: `prt_${"0".repeat(26)}${randomUUID().replaceAll("-", "")}`,
    sessionID, messageID, type: "text", text,
    synthetic: false, ignored: true,
    metadata: { system1router: "routing-status" },
  } as Part);
}

async function tuiIsAlive(directory: string): Promise<boolean> {
  try {
    const heartbeat = JSON.parse(await fs.readFile(path.join(directory, "heartbeat.json"), "utf8")) as { at?: number };
    return typeof heartbeat.at === "number" && Date.now() - heartbeat.at < 3_000;
  } catch {
    return false;
  }
}

async function requestConsent(
  directory: string,
  current: ConsentRequest["current"],
  recommendation: ConsentRequest["recommendation"],
): Promise<boolean | undefined> {
  if (!(await tuiIsAlive(directory))) return undefined;

  const id = randomUUID();
  const requestPath = path.join(directory, `${id}.request.json`);
  const responsePath = path.join(directory, `${id}.response.json`);
  const createdAt = Date.now();
  let expiresAt = createdAt + await consentTimeoutMs();
  await writeJsonAtomic(requestPath, { id, createdAt, expiresAt, current, recommendation } satisfies ConsentRequest);

  try {
    while (true) {
      try {
        const request = JSON.parse(await fs.readFile(requestPath, "utf8")) as { id?: string; expiresAt?: number };
        if (request.id === id && Number.isSafeInteger(request.expiresAt) && request.expiresAt! > expiresAt) {
          expiresAt = request.expiresAt!;
        }
      } catch {
        // The TUI may be replacing the request atomically while extending its deadline.
      }
      try {
        const response = JSON.parse(await fs.readFile(responsePath, "utf8")) as { id?: string; accepted?: boolean };
        if (response.id === id && typeof response.accepted === "boolean") return response.accepted;
      } catch {
        // The TUI plugin writes an atomic response file after the user chooses.
      }
      if (Date.now() >= expiresAt) return false;
      if (!(await tuiIsAlive(directory))) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  } finally {
    await Promise.all([fs.rm(requestPath, { force: true }), fs.rm(responsePath, { force: true })]);
  }
}

function textFromParts(parts: unknown[]): string {
  return parts
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const value = part as { type?: string; text?: string; ignored?: boolean; synthetic?: boolean };
      return value.type === "text" && !value.ignored && !value.synthetic ? value.text ?? "" : "";
    })
    .filter(Boolean)
    .join("\n");
}

type RecordValue = Record<string, unknown>;
type SessionMessage = { info?: RecordValue; parts?: unknown[] };
type RouterContext = {
  conversationSummary?: string;
  contextTokens?: number;
  files: string[];
  tools: string[];
  attachments: RecordValue[];
  toolCalls: RecordValue[];
};

function asRecord(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function clipText(value: string, limit: number): string {
  const characters = Array.from(value);
  return characters.length > limit ? `${characters.slice(0, limit).join("")}…[truncated]` : value;
}

function keepRecentText(value: string, limit: number): string {
  const characters = Array.from(value);
  if (characters.length <= limit) return value;
  return `[Earlier conversation omitted]\n${characters.slice(-(limit - 30)).join("")}`;
}

function displayFilePath(value: string, directory: string): string {
  let normalized = value.trim().replaceAll("\\", "/");
  if (!normalized) return "";
  if (normalized.startsWith("file://")) {
    try { normalized = decodeURIComponent(new URL(normalized).pathname); } catch { /* Keep the original path */ }
  }
  const root = directory.replaceAll("\\", "/").replace(/\/+$/, "");
  if (root && normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
  if (normalized === root) return ".";
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return normalized.split("/").pop() ?? "";
  return normalized.replace(/^\.\//, "");
}

function recentUnique(values: string[], limit: number): string[] {
  const output: string[] = [];
  for (let index = values.length - 1; index >= 0 && output.length < limit; index--) {
    const value = values[index];
    if (value && !output.includes(value)) output.push(value);
  }
  return output.reverse();
}

function safeToolInput(value: unknown, directory: string, key = ""): unknown {
  if (/token|secret|password|authorization|credential|api.?key/i.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    if (/^(filePath|filename|path|file|workdir)$/i.test(key)) return displayFilePath(value, directory);
    return clipText(value.replaceAll(directory, "."), 240);
  }
  if (Array.isArray(value)) return value.slice(0, 8).map((item) => safeToolInput(item, directory, key));
  const object = asRecord(value);
  if (object) {
    return Object.fromEntries(Object.entries(object).slice(0, 16).map(([name, item]) => [name, safeToolInput(item, directory, name)]));
  }
  return value;
}

function collectFilePaths(value: unknown, directory: string, output: string[], key = ""): void {
  if (typeof value === "string") {
    if (/^(filePath|filename|path|file|files|loaded|workdir)$/i.test(key)) {
      const filename = displayFilePath(value, directory);
      if (filename) output.push(filename);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectFilePaths(item, directory, output, key);
    return;
  }
  const object = asRecord(value);
  if (object) for (const [name, item] of Object.entries(object)) collectFilePaths(item, directory, output, name);
}

function addFilePart(part: RecordValue, directory: string, files: string[], attachments: RecordValue[]): string | undefined {
  const source = asRecord(part.source);
  const filename = typeof part.filename === "string" ? part.filename : typeof source?.path === "string" ? source.path : undefined;
  if (!filename) return undefined;
  const name = displayFilePath(filename, directory);
  if (!name) return undefined;
  files.push(name);
  const mime = typeof part.mime === "string" ? part.mime : undefined;
  attachments.push({ filename: name, ...(mime ? { mime } : {}) });
  const sourceText = asRecord(source?.text)?.value;
  return `[File: ${name}${mime ? ` (${mime})` : ""}]${typeof sourceText === "string" ? `\n${clipText(sourceText, 400)}` : ""}`;
}

function projectConversationContext(
  history: SessionMessage[],
  currentMessageID: string,
  currentParts: unknown[],
  directory: string,
): RouterContext {
  const blocks: string[] = [];
  const files: string[] = [];
  const tools: string[] = [];
  const attachments: RecordValue[] = [];
  const toolCalls: RecordValue[] = [];
  const currentFiles: string[] = [];
  let contextTokens: number | undefined;

  for (const rawPart of currentParts) {
    const part = asRecord(rawPart);
    if (part?.type === "file") {
      const label = addFilePart(part, directory, files, attachments);
      if (label) currentFiles.push(label);
    }
  }

  for (const message of history.slice(-100)) {
    const info = asRecord(message.info);
    const messageID = typeof info?.id === "string" ? info.id : undefined;
    if (messageID === currentMessageID) continue;
    const role = info?.role === "user" ? "User" : info?.role === "assistant" ? "Assistant" : undefined;
    if (!role) continue;
    // The latest assistant usage tells how much context the provider has cached.
    const tokens = asRecord(info?.tokens);
    if (role === "Assistant" && tokens) {
      const cache = asRecord(tokens.cache) ?? {};
      const total = [tokens.input, cache.read, cache.write].reduce<number>((sum, value) => sum + (typeof value === "number" ? value : 0), 0);
      if (total > 0) contextTokens = total;
    }

    const messageParts: string[] = [];
    for (const rawPart of message.parts ?? []) {
      const part = asRecord(rawPart);
      if (!part) continue;
      const metadata = asRecord(part.metadata);
      if (metadata?.system1router) continue;

      if (part.type === "text" && !(role === "User" && part.ignored === true) && typeof part.text === "string" && part.text) {
        messageParts.push(clipText(part.text.replaceAll(directory, "."), 900));
        continue;
      }
      if (part.type === "file") {
        const label = addFilePart(part, directory, files, attachments);
        if (label) messageParts.push(label);
        continue;
      }
      if (part.type === "reasoning" && typeof part.text === "string" && part.text) {
        messageParts.push(`Reasoning:\n${clipText(part.text.replaceAll(directory, "."), 500)}`);
        continue;
      }
      if (part.type === "tool") {
        const tool = typeof part.tool === "string" ? part.tool : "tool";
        const state = asRecord(part.state) ?? {};
        const status = typeof state.status === "string" ? state.status : "unknown";
        const input = asRecord(state.input) ?? {};
        const stateMetadata = asRecord(state.metadata) ?? {};
        const stateTime = asRecord(state.time) ?? {};
        tools.push(tool);
        collectFilePaths(input, directory, files);
        collectFilePaths(stateMetadata.loaded, directory, files, "loaded");
        for (const attachment of Array.isArray(state.attachments) ? state.attachments : []) {
          const label = addFilePart(asRecord(attachment) ?? {}, directory, files, attachments);
          if (label) messageParts.push(label);
        }

        const inputSummary = clipText(JSON.stringify(safeToolInput(input, directory)), 180);
        toolCalls.push({ tool, status, input: inputSummary });

        let output = "";
        if (status === "completed") {
          output = typeof stateTime.compacted === "number" ? "[Old tool result content cleared]" : typeof state.output === "string" ? state.output : "";
        } else if (status === "error") {
          output = typeof state.error === "string" ? state.error : "[Tool failed]";
        } else {
          output = `[Tool ${status}]`;
        }
        const detail = clipText(output.replaceAll(directory, "."), 700);
        messageParts.push(`Tool ${tool} (${status})\nInput: ${inputSummary}${detail ? `\nOutput:\n${detail}` : ""}`);
        continue;
      }
      if (part.type === "subtask") {
        const agent = typeof part.agent === "string" ? part.agent : "agent";
        tools.push(agent);
        const description = typeof part.description === "string" ? part.description : "delegated task";
        const prompt = typeof part.prompt === "string" ? clipText(part.prompt, 300) : "";
        messageParts.push(`Delegated to ${agent}: ${description}${prompt ? `\n${prompt}` : ""}`);
      }
    }
    if (messageParts.length) blocks.push(`${role}:\n${messageParts.join("\n")}`);
  }

  if (currentFiles.length) blocks.push(`Current attachments:\n${currentFiles.join("\n")}`);
  const summary = keepRecentText(blocks.join("\n\n"), 3_000);
  const recentCalls = toolCalls.slice(-5);
  const uniqueAttachments = Array.from(new Map(attachments.map((item) => [`${item.filename}:${item.mime ?? ""}`, item])).values()).slice(-16);

  return {
    ...(summary ? { conversationSummary: summary } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    files: recentUnique(files, 8).map((file) => clipText(file, 64)),
    tools: recentUnique(tools, 10).map((tool) => clipText(tool, 32)),
    attachments: uniqueAttachments,
    toolCalls: recentCalls,
  };
}

async function sessionHistory(client: Parameters<Plugin>[0]["client"], sessionID: string, directory: string): Promise<SessionMessage[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      client.session.messages({ path: { id: sessionID }, query: { directory, limit: 100 } }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("session history timeout")), 1_000); }),
    ]);
    return Array.isArray(response.data) ? response.data as SessionMessage[] : [];
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function invoke(binary: string, payload: unknown, verbose: boolean, timeoutMs = 10_000): Promise<RouterResult> {
  return new Promise((resolve) => {
    const environmentVerbose = process.env.SYSTEM1ROUTER_VERBOSE;
    const child = spawn(binary, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SYSTEM1ROUTER_VERBOSE: environmentVerbose === undefined ? (verbose ? "1" : "0") : environmentVerbose },
    });
    const output: Uint8Array[] = [];
    const errors: Uint8Array[] = [];
    const timer = setTimeout(() => {
      child.kill();
      resolve({ diagnostic: { code: "timeout" } });
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => output.push(new Uint8Array(chunk)));
    child.stderr.on("data", (chunk: Buffer) => {
      errors.push(new Uint8Array(chunk));
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ diagnostic: { code: "startup_failure" } });
    });
    child.on("close", () => {
      clearTimeout(timer);
      const providerTrace = providerTraceFromStderr(Buffer.concat(errors).toString("utf8"));
      try {
        resolve({ ...(JSON.parse(Buffer.concat(output).toString("utf8")) as RouterResult), ...(providerTrace ? { providerTrace } : {}) });
      } catch {
        resolve({ diagnostic: { code: "malformed_response" }, ...(providerTrace ? { providerTrace } : {}) });
      }
    });
    // The executable may exit before reading stdin (e.g. invalid config).
    // EPIPE should fail this turn open rather than crash the plugin process.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

type CatalogModel = { provider: string; model: string; variants: string[]; cost?: { input: number; output: number; cacheRead: number } };
const CATALOG_TTL_MS = 60_000;

function catalogFromProviders(data: unknown): CatalogModel[] {
  const value = asRecord(data);
  const connected = Array.isArray(value?.connected) ? value.connected : [];
  const providers = Array.isArray(value?.all) ? value.all : [];
  return providers.flatMap((rawProvider) => {
    const provider = asRecord(rawProvider);
    if (typeof provider?.id !== "string" || !connected.includes(provider.id)) return [];
    return Object.values(asRecord(provider.models) ?? {}).flatMap((rawModel) => {
      const model = asRecord(rawModel);
      if (typeof model?.id !== "string") return [];
      const variants = Object.entries(asRecord(model.variants) ?? {})
        .filter(([, options]) => asRecord(options)?.disabled !== true)
        .map(([name]) => name);
      const cost = asRecord(model.cost);
      const cache = asRecord(cost?.cache);
      const price = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
      return [{
        provider: provider.id as string,
        model: model.id,
        variants,
        ...(cost ? { cost: { input: price(cost.input), output: price(cost.output), cacheRead: price(cache?.read) } } : {}),
      }];
    });
  });
}

export const System1RouterServer: Plugin = async ({ client, directory }) => {
  const seen = new Set<string>();
  let catalogCache: { at: number; models: CatalogModel[] } | undefined;

  // The provider list rarely changes; refetching it on every prompt adds latency before the dialog.
  const loadCatalog = async (): Promise<CatalogModel[]> => {
    if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache.models;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const providers = await Promise.race([
        client.provider.list({ query: { directory } }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("catalog timeout")), 1500); }),
      ]);
      const models = catalogFromProviders(providers.data);
      if (models.length) catalogCache = { at: Date.now(), models };
      return models;
    } catch {
      // A missing catalog prevents an unverified switch, but not the turn.
      return catalogCache?.models ?? [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const notified = new Set<string>();
  const binary = process.env.SYSTEM1ROUTER_BIN ?? "system1router";
  // Loads the local model, when selected, before the first prompt: one process
  // serves every session and exits after the last one.
  spawn(binary, ["model", "start"], { stdio: "ignore" }).on("error", () => {});

  const notify = async (key: string, message: string, variant: "info" | "warning" | "error" = "info") => {
    if (notified.has(key)) return;
    notified.add(key);
    try {
      await client.tui.showToast({
        query: { directory },
        body: { title: "System1Router", message, variant, duration: 10000 },
      });
    } catch {
      process.stderr.write(`[system1router] ${message}\n`);
    }
  };

  return {
    "chat.message": async (input, output) => {
      const messageID = input.messageID ?? output.message.id;
      const key = `${input.sessionID}:${messageID}`;
      if (seen.has(key)) return;
      if (seen.size > 2048) seen.clear();
      seen.add(key);

      const userMessage = output.message as typeof output.message & {
        model: { providerID: string; modelID: string; variant?: string };
      };
      const model = input.model ?? userMessage.model;
      const current = model?.providerID && model.modelID ? `${model.providerID}/${model.modelID}` : undefined;
      const currentVariant = userMessage.model.variant ?? input.variant;
      const currentModelName = model?.modelID ?? "OpenCode default";
      const enabled = await routerEnabled();
      if (!enabled) {
        await notify("disabled", "Routing is off. Configure the provider and rules, then enable it with /s1router_config.");
        await recordUsage({ host: "opencode", model: current, policyOutcome: "disabled" }).catch(() => {});
        return;
      }

      // This appears immediately, before the model's Thinking indicator.
      void client.tui.showToast({ query: { directory }, body: {
        title: "System1Router", message: "Routing this request…", variant: "info", duration: 3000,
      } }).catch(() => {});

      const [history, catalog, verbose] = await Promise.all([
        sessionHistory(client, input.sessionID, directory),
        loadCatalog(),
        verboseEnabled(),
      ]);
      const query = textFromParts(output.parts);
      const context = projectConversationContext(history, messageID, output.parts, directory);
      const routingStartedAt = Date.now();
      const result = await invoke(binary, {
        protocolVersion: "1",
        host: "opencode",
        event: "chat.message",
        sessionId: input.sessionID,
        turnId: messageID,
        cwd: directory,
        request: { query, attachments: context.attachments, tools: context.toolCalls },
        currentModel: model
          ? { provider: model.providerID, model: model.modelID, variant: userMessage.model.variant ?? input.variant, scope: input.sessionID }
          : undefined,
        context: {
          conversationSummary: context.conversationSummary,
          files: context.files,
          tools: context.tools,
          ...(context.contextTokens ? { contextTokens: context.contextTokens } : {}),
        },
        catalog: { models: catalog },
        capabilities: {
          level: "full-override",
          modelMutation: true,
          interactiveConsent: true,
          gateway: false,
          protocolVersion: "1",
        },
        metadata: { plugin: "opencode", sdk: "@opencode-ai/plugin@1.4.3" },
      }, verbose);

      const appendVerboseDetails = () => {
        if (verbose) appendVerboseTrace(input.sessionID, output.message.id, output, result, query, context, routingStartedAt);
      };

      if (result.diagnostic?.code === "disabled") {
        await notify(
          "disabled",
          "Installed, but routing is disabled. Configure a Jev/Laya provider and set routing.enabled=true in ~/.config/system1router/config.json.",
        );
      } else if (["provider-unavailable", "provider-timeout", "provider-error", "malformed-response"].includes(result.diagnostic?.code ?? "")) {
        await notify(
          result.diagnostic?.code ?? "provider-error",
          "The routing provider could not classify this request. It will continue on the current model; run system1router doctor for diagnostics.",
          "warning",
        );
      } else if (result.diagnostic?.code === "startup_failure") {
        await notify("startup_failure", "System1Router could not start. Check that the executable is on PATH or set SYSTEM1ROUTER_BIN.", "error");
      } else if (result.diagnostic?.code === "malformed_response") {
        await notify("malformed_response", "System1Router returned no decision. Check the config with system1router doctor; the current model will be used.", "warning");
      }

      const recommendation = result.recommendation;
      // The local model predicts the effort itself: its class is a stand-in, not shown.
      const routingClass = result.telemetry?.provider === "local" ? undefined : recommendation?.routingClass ?? result.telemetry?.routingClass;
      const classifier = classifierFamily(result.telemetry?.providerModel);
      if (!recommendation?.provider || !recommendation.model) {
        appendVerboseDetails();
        prependRoutingStatus(input.sessionID, output.message.id, output, routingStatusText(routingClass, currentModelName, currentVariant, classifier));
        await recordUsage({ host: "opencode", model: current, policyOutcome: result.diagnostic?.code }).catch(() => {});
        return;
      }
      const suggested = `${recommendation.provider}/${recommendation.model}`;
      // A rule without a variant accepts whatever effort the current model uses.
      if (current === suggested && (!recommendation.variant || currentVariant === recommendation.variant)) {
        appendVerboseDetails();
        prependRoutingStatus(input.sessionID, output.message.id, output, routingStatusText(routingClass, recommendation.model, recommendation.variant, classifier));
        await recordUsage({ host: "opencode", model: current, policyOutcome: "same-model" }).catch(() => {});
        return;
      }
      if (result.consent === "keep_current_model") {
        appendVerboseDetails();
        prependRoutingStatus(input.sessionID, output.message.id, output, routingStatusText(routingClass, currentModelName, currentVariant, classifier));
        await recordUsage({ host: "opencode", model: current, suggestedModel: suggested, accepted: false }).catch(() => {});
        return;
      }

      const currentChoice = model ? { provider: model.providerID, model: model.modelID, variant: currentVariant } : undefined;
      const suggestedChoice = {
        provider: recommendation.provider,
        model: recommendation.model,
        variant: recommendation.variant,
        routingClass: recommendation.routingClass,
        reason: recommendation.reason,
      };
      const remembered = result.consent === "use_suggested_model" ? undefined : await rememberedChoice(currentChoice, suggestedChoice);
      const accepted = result.consent === "use_suggested_model"
        ? true
        : remembered ?? await requestConsent(consentDirectory(), currentChoice, suggestedChoice);
      if (accepted === undefined) {
        await notify(
          "consent-ui-unavailable",
          "No active OpenCode confirmation dialog is available. Keeping the current model; start the project TUI and retry.",
          "warning",
        );
        appendVerboseDetails();
        prependRoutingStatus(input.sessionID, output.message.id, output, routingStatusText(routingClass, currentModelName, currentVariant, classifier));
        await recordUsage({ host: "opencode", model: current, suggestedModel: suggested, policyOutcome: "consent-unavailable" }).catch(() => {});
        return;
      }
      if (!accepted) {
        appendVerboseDetails();
        // A remembered "never" is a standing choice, so show the model that answers.
        if (remembered === false) prependRoutingStatus(input.sessionID, output.message.id, output, routingStatusText(routingClass, currentModelName, currentVariant, classifier));
        await recordUsage({ host: "opencode", model: current, suggestedModel: suggested, accepted: false, ...(remembered === false ? { remembered: true } : {}) }).catch(() => {});
        return;
      }
      if (!(await routerEnabled())) {
        appendVerboseDetails();
        prependRoutingStatus(input.sessionID, output.message.id, output, routingStatusText(routingClass, currentModelName, currentVariant, classifier));
        await recordUsage({ host: "opencode", model: current, suggestedModel: suggested }).catch(() => {});
        return;
      }

      // chat.message fires before OpenCode saves this user message and starts generation.
      // Mutating its model here routes this same request; no duplicate prompt is submitted.
      userMessage.model = {
        providerID: recommendation.provider,
        modelID: recommendation.model,
        ...(recommendation.variant ? { variant: recommendation.variant } : {}),
      };
      appendVerboseDetails();
      prependRoutingStatus(input.sessionID, output.message.id, output, routingStatusText(routingClass, recommendation.model, recommendation.variant, classifier));
      await recordUsage({ host: "opencode", model: suggested, suggestedModel: suggested, accepted: true, ...(remembered ? { remembered: true } : {}) }).catch(() => {});
      await notify(
        `${key}:accepted`,
        `Using ${suggested}${recommendation.variant ? ` (${recommendation.variant})` : ""} for this request.`,
        "info",
      );
    },
  };
};

type OpenCodeV2ModelRef = { providerID: string; id: string; variant?: string };
type OpenCodeV2Decision = { current: OpenCodeV2ModelRef; routed?: OpenCodeV2ModelRef };

function v2ModelRef(value: unknown): OpenCodeV2ModelRef | undefined {
  const model = asRecord(value);
  if (typeof model?.providerID !== "string" || typeof model.id !== "string") return undefined;
  return {
    providerID: model.providerID,
    id: model.id,
    ...(typeof model.variant === "string" ? { variant: model.variant } : {}),
  };
}

function sameV2Model(left: OpenCodeV2ModelRef, right: OpenCodeV2ModelRef): boolean {
  return left.providerID === right.providerID && left.id === right.id && left.variant === right.variant;
}

function v2ModelLabel(model: OpenCodeV2ModelRef): string {
  return `${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ""}`;
}

function catalogFromV2Models(data: unknown): CatalogModel[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((rawModel) => {
    const model = asRecord(rawModel);
    if (typeof model?.providerID !== "string" || typeof model.id !== "string" || model.enabled === false) return [];
    const variants = (Array.isArray(model.variants) ? model.variants : [])
      .map((item) => asRecord(item)?.id)
      .filter((name): name is string => typeof name === "string");
    const rawCost = Array.isArray(model.cost) ? asRecord(model.cost[0]) : asRecord(model.cost);
    const cache = asRecord(rawCost?.cache);
    const price = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
    return [{
      provider: model.providerID,
      model: model.id,
      variants,
      ...(rawCost ? { cost: { input: price(rawCost.input), output: price(rawCost.output), cacheRead: price(cache?.read) } } : {}),
    }];
  });
}

async function openCodeV2SessionMessages(client: OpenCodeV2Context, sessionID: string): Promise<unknown[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const messages = await Promise.race([
      client.session.context({ sessionID }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("session context timeout")), 1_000); }),
    ]);
    return Array.isArray(messages) ? messages : [];
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function openCodeV2SessionInfo(client: OpenCodeV2Context, sessionID: string): Promise<RecordValue | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const session = await Promise.race([
      client.session.get({ sessionID }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("session info timeout")), 1_000); }),
    ]);
    return asRecord(session);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function latestOpenCodeV2User(messages: unknown[]): RecordValue | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = asRecord(messages[index]);
    if (message?.type === "user") return message;
  }
  return undefined;
}

function addOpenCodeV2File(
  value: unknown,
  directory: string,
  files: string[],
  attachments: RecordValue[],
): string | undefined {
  const file = asRecord(value);
  const source = asRecord(file?.source);
  const filename = typeof file?.name === "string" ? file.name : typeof source?.uri === "string" ? source.uri : undefined;
  if (!filename) return undefined;
  const name = displayFilePath(filename, directory);
  if (!name) return undefined;
  files.push(name);
  const mime = typeof file?.mime === "string" ? file.mime : undefined;
  attachments.push({ filename: name, ...(mime ? { mime } : {}) });
  const description = typeof file?.description === "string" ? clipText(file.description, 240) : undefined;
  return `[File: ${name}${mime ? ` (${mime})` : ""}]${description ? `\n${description}` : ""}`;
}

function openCodeV2ContentText(value: unknown): string {
  if (!Array.isArray(value)) return typeof value === "string" ? value : "";
  return value.flatMap((item) => {
    const part = asRecord(item);
    return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
  }).join("\n");
}

function projectOpenCodeV2Context(
  history: unknown[],
  currentMessageID: string,
  currentFiles: unknown[],
  directory: string,
): RouterContext {
  const blocks: string[] = [];
  const files: string[] = [];
  const tools: string[] = [];
  const attachments: RecordValue[] = [];
  const toolCalls: RecordValue[] = [];
  const currentFileLabels: string[] = [];
  let contextTokens: number | undefined;

  for (const rawFile of currentFiles) {
    const label = addOpenCodeV2File(rawFile, directory, files, attachments);
    if (label) currentFileLabels.push(label);
  }

  for (const rawMessage of history.slice(-100)) {
    const message = asRecord(rawMessage);
    if (!message) continue;
    if (message.id === currentMessageID) continue;
    if (asRecord(message.metadata)?.system1router) continue;

    const type = typeof message.type === "string" ? message.type : "";
    const role = type === "user" ? "User" : type === "assistant" ? "Assistant" : type === "synthetic" ? "Update" : undefined;
    if (role) {
      const messageParts: string[] = [];
      if (typeof message.text === "string" && message.text) {
        messageParts.push(clipText(message.text.replaceAll(directory, "."), 900));
      }
      if (type === "user") {
        for (const rawFile of Array.isArray(message.files) ? message.files : []) {
          const label = addOpenCodeV2File(rawFile, directory, files, attachments);
          if (label) messageParts.push(label);
        }
      }
      if (type === "assistant") {
        const tokens = asRecord(message.tokens);
        if (tokens) {
          const cache = asRecord(tokens.cache) ?? {};
          const total = [tokens.input, cache.read, cache.write].reduce<number>(
            (sum, value) => sum + (typeof value === "number" ? value : 0),
            0,
          );
          if (total > 0) contextTokens = total;
        }
        for (const rawPart of Array.isArray(message.content) ? message.content : []) {
          const part = asRecord(rawPart);
          if (!part) continue;
          if (part.type === "text" && typeof part.text === "string" && part.text) {
            messageParts.push(clipText(part.text.replaceAll(directory, "."), 900));
            continue;
          }
          if (part.type === "reasoning" && typeof part.text === "string" && part.text) {
            messageParts.push(`Reasoning:\n${clipText(part.text.replaceAll(directory, "."), 500)}`);
            continue;
          }
          if (part.type !== "tool") continue;

          const tool = typeof part.name === "string" ? part.name : "tool";
          const state = asRecord(part.state) ?? {};
          const status = typeof state.status === "string" ? state.status : "unknown";
          const input = state.input;
          const inputSummary = clipText(JSON.stringify(safeToolInput(input, directory)) ?? "{}", 180);
          const stateMetadata = asRecord(state.metadata) ?? {};
          tools.push(tool);
          collectFilePaths(input, directory, files);
          collectFilePaths(stateMetadata.loaded, directory, files, "loaded");
          toolCalls.push({ tool, status, input: inputSummary });

          let output = "";
          if (status === "completed") output = openCodeV2ContentText(state.content);
          else if (status === "error") output = typeof asRecord(state.error)?.message === "string" ? asRecord(state.error)!.message as string : "[Tool failed]";
          else output = `[Tool ${status}]`;
          const detail = clipText(output.replaceAll(directory, "."), 700);
          messageParts.push(`Tool ${tool} (${status})\nInput: ${inputSummary}${detail ? `\nOutput:\n${detail}` : ""}`);
        }
      }
      if (messageParts.length) blocks.push(`${role}:\n${messageParts.join("\n")}`);
      continue;
    }

    if (type === "shell") {
      const command = typeof message.command === "string" ? message.command : "shell";
      const status = typeof message.status === "string" ? message.status : "unknown";
      const shellOutput = asRecord(message.output)?.output;
      tools.push("shell");
      messagePartsForShell(blocks, command, status, typeof shellOutput === "string" ? shellOutput : "", directory);
    } else if (type === "skill" && typeof message.name === "string") {
      blocks.push(`Assistant:\nSkill activated: ${clipText(message.name, 80)}`);
    }
  }

  if (currentFileLabels.length) blocks.push(`Current attachments:\n${currentFileLabels.join("\n")}`);
  const summary = keepRecentText(blocks.join("\n\n"), 3_000);
  const uniqueAttachments = Array.from(new Map(attachments.map((item) => [`${item.filename}:${item.mime ?? ""}`, item])).values()).slice(-16);
  return {
    ...(summary ? { conversationSummary: summary } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    files: recentUnique(files, 8).map((file) => clipText(file, 64)),
    tools: recentUnique(tools, 10).map((tool) => clipText(tool, 32)),
    attachments: uniqueAttachments,
    toolCalls: toolCalls.slice(-5),
  };
}

function messagePartsForShell(blocks: string[], command: string, status: string, output: string, directory: string): void {
  const detail = clipText(output.replaceAll(directory, "."), 700);
  blocks.push(`Assistant:\nShell (${status}): ${clipText(command, 180)}${detail ? `\nOutput:\n${detail}` : ""}`);
}

async function setupOpenCodeV2(context: OpenCodeV2Context): Promise<void> {
  const seen = new Map<string, OpenCodeV2Decision>();
  const notified = new Set<string>();
  let catalogCache: { at: number; directory: string; models: CatalogModel[] } | undefined;
  const binary = process.env.SYSTEM1ROUTER_BIN ?? "system1router";

  // Keep the V1 behavior for users with the local classifier selected. This is a no-op for Jev/Laya.
  spawn(binary, ["model", "start"], { stdio: "ignore" }).on("error", () => {});

  const remember = (key: string, value: OpenCodeV2Decision) => {
    seen.set(key, value);
    if (seen.size > 2048) {
      const oldest = seen.keys().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
  };

  const notify = async (key: string, message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
    if (notified.has(key)) return;
    notified.add(key);
    if (notified.size > 2048) {
      const oldest = notified.values().next();
      if (!oldest.done) notified.delete(oldest.value);
    }
    try {
      if (!(await tuiIsAlive(consentDirectory()))) {
        process.stderr.write(`[system1router] ${message}\n`);
        return;
      }
      const id = randomUUID();
      await writeJsonAtomic(path.join(consentDirectory(), `${id}.notice.json`), {
        id, createdAt: Date.now(), title: "System1Router", message, variant, duration: 5000,
      });
    } catch {
      process.stderr.write(`[system1router] ${message}\n`);
    }
  };

  const loadCatalog = async (directory: string): Promise<CatalogModel[]> => {
    if (catalogCache && catalogCache.directory === directory && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
      return catalogCache.models;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        context.model.list({ location: { directory } }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("catalog timeout")), 1500); }),
      ]);
      const models = catalogFromV2Models(response.data);
      if (models.length) catalogCache = { at: Date.now(), directory, models };
      return models.length ? models : catalogCache?.directory === directory ? catalogCache.models : [];
    } catch {
      return catalogCache?.directory === directory ? catalogCache.models : [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  await context.session.hook("experimental.model.resolve", async (event) => {
    if (event.kind !== "primary") return;
    const current = v2ModelRef(event.model);
    if (!current) return;

    let decisionKey: string | undefined;
    try {
      const [history, session] = await Promise.all([
        openCodeV2SessionMessages(context, event.sessionID),
        openCodeV2SessionInfo(context, event.sessionID),
      ]);
      const userMessage = latestOpenCodeV2User(history);
      if (!userMessage || typeof userMessage.id !== "string") return;
      decisionKey = `${event.sessionID}:${userMessage.id}`;

      const cached = seen.get(decisionKey);
      const enabled = await routerEnabled();
      if (!enabled) {
        if (cached && sameV2Model(cached.current, current) && !cached.routed) return;
        remember(decisionKey, { current });
        await notify("disabled", "Routing is off. Configure the provider and rules, then enable it with /s1router_config.");
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), policyOutcome: "disabled" }).catch(() => {});
        return;
      }

      if (cached && sameV2Model(cached.current, current)) {
        if (cached.routed) event.model = cached.routed as typeof event.model;
        return;
      }

      void notify(`${decisionKey}:routing`, "Routing this request…");
      const location = asRecord(session?.location);
      const directory = typeof location?.directory === "string" ? location.directory : context.location.directory;
      const [catalog, verbose] = await Promise.all([loadCatalog(directory), verboseEnabled()]);
      const query = typeof userMessage.text === "string" ? userMessage.text : "";
      const projected = projectOpenCodeV2Context(
        history,
        userMessage.id,
        Array.isArray(userMessage.files) ? userMessage.files : [],
        directory,
      );
      const result = await invoke(binary, {
        protocolVersion: "1",
        host: "opencode",
        event: "chat.message",
        sessionId: event.sessionID,
        turnId: userMessage.id,
        cwd: directory,
        request: { query, attachments: projected.attachments, tools: projected.toolCalls },
        currentModel: {
          provider: current.providerID,
          model: current.id,
          variant: current.variant,
          scope: event.sessionID,
        },
        context: {
          conversationSummary: projected.conversationSummary,
          files: projected.files,
          tools: projected.tools,
          ...(projected.contextTokens ? { contextTokens: projected.contextTokens } : {}),
        },
        catalog: { models: catalog },
        capabilities: {
          level: "full-override",
          modelMutation: true,
          interactiveConsent: true,
          gateway: false,
          protocolVersion: "1",
        },
        metadata: { plugin: "opencode", sdk: "@opencode/plugin@2.6.1", hook: "experimental.model.resolve" },
      }, verbose);

      if (result.diagnostic?.code === "disabled") {
        await notify("disabled", "Installed, but routing is disabled. Configure a provider and set routing.enabled=true in your System1Router config.");
      } else if (["provider-unavailable", "provider-timeout", "provider-error", "malformed-response"].includes(result.diagnostic?.code ?? "")) {
        await notify(
          result.diagnostic?.code ?? "provider-error",
          "The routing provider could not classify this request. It will continue on the current model; run system1router doctor for diagnostics.",
          "warning",
        );
      } else if (result.diagnostic?.code === "startup_failure") {
        await notify("startup_failure", "System1Router could not start. Check that the executable is on PATH or set SYSTEM1ROUTER_BIN.", "error");
      } else if (result.diagnostic?.code === "malformed_response") {
        await notify("malformed_response", "System1Router returned no decision. Check the config with system1router doctor; the current model will be used.", "warning");
      }

      const recommendation = result.recommendation;
      if (!recommendation?.provider || !recommendation.model) {
        remember(decisionKey, { current });
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), policyOutcome: result.diagnostic?.code }).catch(() => {});
        return;
      }

      const suggested = `${recommendation.provider}/${recommendation.model}`;
      const suggestedLabel = `${suggested}${recommendation.variant ? ` (${recommendation.variant})` : ""}`;
      if (recommendation.provider !== current.providerID) {
        remember(decisionKey, { current });
        await notify(
          `${decisionKey}:provider-unsupported`,
          `OpenCode 2 only permits per-request routing within the selected provider. Keeping ${v2ModelLabel(current)} instead of ${suggestedLabel}.`,
          "warning",
        );
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), suggestedModel: suggested, policyOutcome: "provider-switch-unsupported" }).catch(() => {});
        return;
      }

      const target = catalog.find((item) => item.provider === recommendation.provider && item.model === recommendation.model);
      if (!target || (recommendation.variant && !target.variants.includes(recommendation.variant))) {
        remember(decisionKey, { current });
        await notify(
          `${decisionKey}:model-unavailable`,
          `The suggested model ${suggestedLabel} is not available in this OpenCode location. Keeping ${v2ModelLabel(current)}.`,
          "warning",
        );
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), suggestedModel: suggested, policyOutcome: "model-unavailable" }).catch(() => {});
        return;
      }

      if (current.providerID === recommendation.provider && current.id === recommendation.model && (!recommendation.variant || current.variant === recommendation.variant)) {
        remember(decisionKey, { current });
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), policyOutcome: "same-model" }).catch(() => {});
        return;
      }
      if (result.consent === "keep_current_model") {
        remember(decisionKey, { current });
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), suggestedModel: suggested, accepted: false }).catch(() => {});
        return;
      }

      const currentChoice = { provider: current.providerID, model: current.id, variant: current.variant };
      const suggestedChoice = {
        provider: recommendation.provider,
        model: recommendation.model,
        variant: recommendation.variant,
        routingClass: recommendation.routingClass,
        reason: recommendation.reason,
      };
      const remembered = result.consent === "use_suggested_model" ? undefined : await rememberedChoice(currentChoice, suggestedChoice);
      const accepted = result.consent === "use_suggested_model"
        ? true
        : remembered ?? await requestConsent(consentDirectory(), currentChoice, suggestedChoice);
      if (accepted === undefined) {
        remember(decisionKey, { current });
        await notify(
          `${decisionKey}:consent-ui-unavailable`,
          "No active OpenCode confirmation dialog is available. Keeping the current model; start the project TUI and retry.",
          "warning",
        );
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), suggestedModel: suggested, policyOutcome: "consent-unavailable" }).catch(() => {});
        return;
      }
      if (!accepted) {
        remember(decisionKey, { current });
        if (remembered === false) {
          await notify(`${decisionKey}:remembered-decline`, `Keeping ${v2ModelLabel(current)} for this model pair.`, "info");
        }
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), suggestedModel: suggested, accepted: false, ...(remembered === false ? { remembered: true } : {}) }).catch(() => {});
        return;
      }
      if (!(await routerEnabled())) {
        remember(decisionKey, { current });
        await recordUsage({ host: "opencode", model: v2ModelLabel(current), suggestedModel: suggested }).catch(() => {});
        return;
      }

      const routed: OpenCodeV2ModelRef = {
        providerID: recommendation.provider,
        id: recommendation.model,
        ...(recommendation.variant ? { variant: recommendation.variant } : {}),
      };
      event.model = routed as typeof event.model;
      remember(decisionKey, { current, routed });
      await recordUsage({ host: "opencode", model: v2ModelLabel(routed), suggestedModel: suggested, accepted: true, ...(remembered ? { remembered: true } : {}) }).catch(() => {});
      await notify(
        `${decisionKey}:accepted`,
        `Using ${suggestedLabel} for this request.`,
        "success",
      );
    } catch (error) {
      if (decisionKey) remember(decisionKey, { current });
      await recordUsage({ host: "opencode", model: v2ModelLabel(current), policyOutcome: "plugin-error" }).catch(() => {});
      await notify(
        decisionKey ? `${decisionKey}:plugin-error` : `${event.sessionID}:plugin-error`,
        `System1Router could not inspect this request; keeping ${v2ModelLabel(current)}. The prompt will continue unchanged.`,
        "warning",
      );
      process.stderr.write(`[system1router] OpenCode V2 request routing failed: ${String(error)}\n`);
    }
  });
}

export default { id: "system1router", server: System1RouterServer, setup: setupOpenCodeV2 };
