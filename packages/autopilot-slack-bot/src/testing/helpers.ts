import { expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { SlackBotConfig } from "../config.ts";
import { type RunSlackBotOptions, runSlackBot } from "../runner.ts";

export interface RecordedCall {
  agent: string;
  args: string[];
  prompt: string;
  cwd: string;
  envOrca: string[];
  envSlackTokens: string[];
}

export interface PostedMessage {
  channel: string;
  thread_ts?: string;
  text: string;
}

export interface ReactionCall {
  method: "reactions.add" | "reactions.remove";
  channel: string;
  timestamp: string;
  name: string;
}

export interface WorldCleanup {
  dir: string;
  servers: Array<{ stop: (closeActive?: boolean) => void }>;
  restoreEnv: () => void;
}

export function cleanupWorlds(cleanups: WorldCleanup[]): void {
  for (const c of cleanups.splice(0)) {
    for (const s of c.servers) s.stop(true);
    c.restoreEnv();
    rmSync(c.dir, { recursive: true, force: true });
  }
}

export function setupWorld(cleanups: WorldCleanup[], agentScript: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "autopilot-slack-e2e-"));
  const bin = join(root, "bin");
  const stateDir = join(root, "state");
  const callsPath = join(root, "calls.jsonl");
  const counterPath = join(root, "counter.txt");
  const scriptPath = join(root, "agent-script.json");
  const soul = join(root, "SOUL.md");
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(soul, "# Test Slack Soul\n調査結果をスレッドへ報告すること。\n");
  writeFileSync(scriptPath, JSON.stringify(agentScript));
  writeFileSync(counterPath, "0");

  const installFakeAgent = (name: "claude" | "agy" | "codex") => {
    const wrapper = join(bin, name);
    writeFileSync(
      wrapper,
      `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const prompt = args.at(-1) ?? "";
const envOrca = Object.keys(process.env).filter((k) => k.startsWith("ORCA_"));
const envSlackTokens = Object.keys(process.env).filter((k) => /^SLACK_.*_TOKEN(?:_FILE)?$/.test(k));
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ agent: ${JSON.stringify(name)}, args, prompt, cwd: process.cwd(), envOrca, envSlackTokens }) + "\\n");

const idx = Number(readFileSync(${JSON.stringify(counterPath)}, "utf8")) + 1;
writeFileSync(${JSON.stringify(counterPath)}, String(idx));
const script = JSON.parse(readFileSync(${JSON.stringify(scriptPath)}, "utf8"));
const byPrompt = Object.entries(script.byPrompt ?? {}).find(([k]) => prompt.includes(k))?.[1];
const step = byPrompt ?? script[String(idx)] ?? script[${JSON.stringify(name)}] ?? { code: 0, stdout: "ok" };
if (step.pidFile) {
  writeFileSync(step.pidFile, String(process.pid));
}
if (step.sleepMs) await Bun.sleep(step.sleepMs);
if (step.writeWorkdirFile) {
  writeFileSync(step.writeWorkdirFile, step.writeWorkdirContent ?? "dirty\\n");
}
if (step.stdout) process.stdout.write(step.stdout);
if (step.stderr) process.stderr.write(step.stderr);
process.exit(step.code ?? 0);
`,
    );
    chmodSync(wrapper, 0o755);
  };
  installFakeAgent("claude");
  installFakeAgent("agy");
  installFakeAgent("codex");

  const savedEnv = {
    PATH: process.env.PATH,
    AUTOPILOT_STATE_DIR: process.env.AUTOPILOT_STATE_DIR,
    AUTOPILOT_MODELS: process.env.AUTOPILOT_MODELS,
    SLACK_API_BASE_URL: process.env.SLACK_API_BASE_URL,
    SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN,
    SLACK_APP_TOKEN: process.env.SLACK_APP_TOKEN,
    SLACK_BOT_TOKEN_FILE: process.env.SLACK_BOT_TOKEN_FILE,
    SLACK_APP_TOKEN_FILE: process.env.SLACK_APP_TOKEN_FILE,
    ORCA_PANE_KEY: process.env.ORCA_PANE_KEY,
  };

  process.env.PATH = `${bin}:${savedEnv.PATH ?? ""}`;
  process.env.AUTOPILOT_STATE_DIR = stateDir;

  const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];
  cleanups.push({
    dir: root,
    servers,
    restoreEnv: () => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  });

  const readCalls = (): RecordedCall[] => {
    try {
      return readFileSync(callsPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as RecordedCall);
    } catch {
      return [];
    }
  };

  const setScript = (next: Record<string, unknown>) => {
    writeFileSync(scriptPath, JSON.stringify(next));
  };

  return { root, bin, stateDir, soul, servers, readCalls, setScript };
}

export function createMockSlackServer(opts: {
  botUserId?: string;
  botId?: string;
  authFailCount?: number;
  failConnectionsOpenOnCall?: number;
  failRepliesError?: string;
  repliesDelayMs?: number;
  failPostOnCall?: number;
  postDelayMs?: number;
  failReactionsAddError?: string | ((callCount: number) => string | undefined);
  failReactionsRemoveError?: string | ((callCount: number) => string | undefined);
  reactionsDelayMs?: number;
  onRepliesCalled?: () => void;
  onPostCalled?: (callCount: number) => void;
  onReactionCalled?: (call: ReactionCall) => void;
  authorizeRequest?: (method: string, authorization: string | null) => boolean;
  threads?: Record<string, Array<Record<string, unknown>>>;
}) {
  const botUserId = opts.botUserId ?? "U_CUSTOM_BOT";
  const botId = opts.botId ?? "B_CUSTOM_BOT";
  let authFailuresRemaining = opts.authFailCount ?? 0;
  let connectionsOpenCalls = 0;

  const posted: PostedMessage[] = [];
  const repliesCalls: Array<{ channel: string; ts: string }> = [];
  const reactionCalls: ReactionCall[] = [];
  const activeReactions = new Map<string, Set<string>>();
  const apiAuthHeaders: Array<{ method: string; authorization: string | null }> = [];
  const acked: string[] = [];
  const wsClients = new Set<ServerWebSocket<unknown>>();
  let postCounter = 0;
  let reactionsAddCounter = 0;
  let reactionsRemoveCounter = 0;

  let port = 0;
  const srv = Bun.serve({
    port: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/slack/socket") {
        if (server.upgrade(req)) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      if (!url.pathname.startsWith("/slack/api/")) {
        return new Response("not found", { status: 404 });
      }
      const method = url.pathname.slice("/slack/api/".length);
      const authorization = req.headers.get("authorization");
      apiAuthHeaders.push({ method, authorization });
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

      if (opts.authorizeRequest && !opts.authorizeRequest(method, authorization)) {
        return Response.json({ ok: false, error: "invalid_auth" }, { status: 401 });
      }

      if (method === "auth.test") {
        if (authFailuresRemaining > 0) {
          authFailuresRemaining--;
          return Response.json({ ok: false, error: "starting" }, { status: 503 });
        }
        return Response.json({ ok: true, user_id: botUserId, bot_id: botId, user: "test-bot" });
      }
      if (method === "apps.connections.open") {
        connectionsOpenCalls++;
        if (
          opts.failConnectionsOpenOnCall !== undefined &&
          connectionsOpenCalls >= opts.failConnectionsOpenOnCall
        ) {
          return Response.json({ ok: false, error: "invalid_auth" }, { status: 401 });
        }
        return Response.json({
          ok: true,
          url: `ws://127.0.0.1:${port}/slack/socket?ticket=t-${connectionsOpenCalls}`,
        });
      }
      if (method === "conversations.replies") {
        const channel = String(body.channel ?? "");
        const ts = String(body.ts ?? "");
        repliesCalls.push({ channel, ts });
        opts.onRepliesCalled?.();
        if (opts.repliesDelayMs) {
          await Bun.sleep(opts.repliesDelayMs);
        }
        if (opts.failRepliesError) {
          return Response.json({ ok: false, error: opts.failRepliesError });
        }
        const messages = opts.threads?.[`${channel}:${ts}`] ?? [];
        return Response.json({ ok: true, messages, has_more: false });
      }
      if (method === "chat.postMessage") {
        postCounter++;
        opts.onPostCalled?.(postCounter);
        if (opts.postDelayMs) {
          await Bun.sleep(opts.postDelayMs);
        }
        if (opts.failPostOnCall !== undefined && postCounter === opts.failPostOnCall) {
          return Response.json({ ok: false, error: "channel_not_found" });
        }
        const msg: PostedMessage = {
          channel: String(body.channel ?? ""),
          ...(typeof body.thread_ts === "string" ? { thread_ts: body.thread_ts } : {}),
          text: String(body.text ?? ""),
        };
        posted.push(msg);
        return Response.json({ ok: true, channel: msg.channel, ts: `bot.${postCounter}` });
      }
      if (method === "reactions.add" || method === "reactions.remove") {
        const call: ReactionCall = {
          method,
          channel: String(body.channel ?? ""),
          timestamp: String(body.timestamp ?? ""),
          name: String(body.name ?? ""),
        };
        reactionCalls.push(call);
        opts.onReactionCalled?.(call);
        if (opts.reactionsDelayMs) {
          await Bun.sleep(opts.reactionsDelayMs);
        }
        const key = `${call.channel}:${call.timestamp}`;
        if (method === "reactions.add") {
          reactionsAddCounter++;
          const injected =
            typeof opts.failReactionsAddError === "function"
              ? opts.failReactionsAddError(reactionsAddCounter)
              : opts.failReactionsAddError;
          if (injected) {
            return Response.json({ ok: false, error: injected });
          }
          let set = activeReactions.get(key);
          if (!set) {
            set = new Set();
            activeReactions.set(key, set);
          }
          if (set.has(call.name)) {
            return Response.json({ ok: false, error: "already_reacted" });
          }
          set.add(call.name);
          return Response.json({ ok: true });
        }
        reactionsRemoveCounter++;
        const injected =
          typeof opts.failReactionsRemoveError === "function"
            ? opts.failReactionsRemoveError(reactionsRemoveCounter)
            : opts.failReactionsRemoveError;
        if (injected) {
          return Response.json({ ok: false, error: injected });
        }
        const set = activeReactions.get(key);
        if (!set?.has(call.name)) {
          return Response.json({ ok: false, error: "no_reaction" });
        }
        set.delete(call.name);
        if (set.size === 0) activeReactions.delete(key);
        return Response.json({ ok: true });
      }
      return Response.json({ ok: false, error: "unknown_method" });
    },
    websocket: {
      open(ws) {
        wsClients.add(ws);
        ws.send(JSON.stringify({ type: "hello", num_connections: wsClients.size }));
      },
      message(_ws, raw) {
        const parsed = JSON.parse(String(raw)) as { envelope_id?: string };
        if (parsed.envelope_id) acked.push(parsed.envelope_id);
      },
      close(ws) {
        wsClients.delete(ws);
      },
    },
  });
  port = srv.port ?? 0;

  let envSeq = 0;
  const emitEvent = (event: Record<string, unknown>) => {
    const ws = [...wsClients].find((client) => client.readyState === WebSocket.OPEN);
    if (!ws) throw new Error("no ws connected");
    envSeq++;
    ws.send(
      JSON.stringify({
        envelope_id: `env-${envSeq}`,
        type: "events_api",
        payload: {
          type: "event_callback",
          event,
        },
      }),
    );
  };

  return {
    srv,
    baseUrl: `http://127.0.0.1:${srv.port}/slack/api/`,
    posted,
    repliesCalls,
    reactionCalls,
    activeReactions,
    apiAuthHeaders,
    acked,
    wsClients,
    emitEvent,
  };
}

export async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await Bun.sleep(15);
  }
  throw new Error("waitFor timeout");
}

export async function withTestSlackBot(
  config: SlackBotConfig,
  fn: (botPromise: Promise<number>) => Promise<void>,
  opts: {
    overrides?: Partial<Omit<RunSlackBotOptions, "config">>;
    expectedExitCode?: number | null;
    beforeStop?: () => void;
  } = {},
): Promise<void> {
  const botPromise = runSlackBot({
    config,
    pingIntervalMs: 0,
    inactivityTimeoutMs: 10_000,
    helloTimeoutMs: 5000,
    initialBackoffMs: 20,
    maxBackoffMs: 50,
    authRetryInitialMs: 10,
    authRetryMaxMs: 20,
    ...opts.overrides,
  });

  let fnErr: unknown;
  let hasFnErr = false;
  let cleanupErr: unknown;
  let hasCleanupErr = false;
  try {
    await fn(botPromise);
  } catch (e) {
    fnErr = e;
    hasFnErr = true;
  } finally {
    try {
      opts.beforeStop?.();
    } catch (e) {
      cleanupErr = e;
      hasCleanupErr = true;
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      const code = await botPromise;
      if (!hasFnErr && !hasCleanupErr && opts.expectedExitCode !== null) {
        expect(code).toBe(opts.expectedExitCode ?? 0);
      }
    }
  }
  if (hasFnErr && hasCleanupErr) {
    throw new AggregateError([fnErr, cleanupErr], "テスト本体と後処理の両方で失敗した");
  }
  if (hasFnErr) throw fnErr;
  if (hasCleanupErr) throw cleanupErr;
}
