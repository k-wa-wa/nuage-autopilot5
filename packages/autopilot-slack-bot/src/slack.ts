import { type TokenProvider, TokenReadError, type TokenSource } from "./config.ts";
import type { SlackThreadMessage } from "./prompt.ts";
import type { BotIdentity, SlackEvent } from "./router.ts";

export const DEFAULT_TOKEN_REFRESH_TIMEOUT_MS = 4 * 60 * 1000;
export const DEFAULT_TOKEN_REFRESH_INITIAL_DELAY_MS = 1000;
export const DEFAULT_TOKEN_REFRESH_MAX_DELAY_MS = 10_000;

const FATAL_SLACK_ERRORS = new Set([
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
  "invalid_arg_name",
  "missing_scope",
  "channel_not_found",
  "thread_not_found",
  "message_not_found",
  "already_reacted",
  "no_reaction",
  "invalid_name",
  "no_item_specified",
  "too_many_reactions",
  "unknown_method",
]);

export class SlackApiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(message: string, opts: { code: string; status?: number; retryable: boolean }) {
    super(message);
    this.name = "SlackApiError";
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable;
  }
}

export interface SlackTokenChannel {
  kind: "file" | "env";
  getToken: TokenProvider;
}

export interface WithFreshTokenOptions {
  method?: string;
  timeoutMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  allowFirstAttemptWhenAborted?: boolean;
  onRetry?: (info: { code: string; attempt: number; delayMs: number; error: unknown }) => void;
}

export interface SlackWebClientOptions {
  apiBaseUrl: string;
  botToken: string | TokenProvider;
  appToken: string | TokenProvider;
  botTokenSource?: TokenSource;
  appTokenSource?: TokenSource;
  fetchFn?: typeof fetch;
  requestTimeoutMs?: number;
  tokenRefreshTimeoutMs?: number;
  tokenRefreshInitialDelayMs?: number;
  tokenRefreshMaxDelayMs?: number;
  signal?: AbortSignal;
  warn?: (msg: string) => void;
}

function toTokenChannel(
  tokenOrProvider: string | TokenProvider,
  explicitSource?: TokenSource,
): SlackTokenChannel {
  const getToken: TokenProvider =
    typeof tokenOrProvider === "function" ? tokenOrProvider : async () => tokenOrProvider;
  const kind: "file" | "env" =
    explicitSource?.kind ??
    (typeof tokenOrProvider === "function" ? (tokenOrProvider.kind ?? "env") : "env");
  return { kind, getToken };
}

function resolveRetrySignal(
  primary?: AbortSignal,
  secondary?: AbortSignal,
): AbortSignal | undefined {
  if (!secondary || secondary === primary) return primary;
  if (!primary) return secondary;
  return AbortSignal.any([primary, secondary]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * トークン取得と API 呼び出しを包み、ファイル由来トークンの切替直後の invalid_auth や
 * 一時的な読み取り失敗（空ファイル・未生成）を一定時間バックオフ付きで再読込・再試行する。
 */
export async function withFreshToken<T>(
  source: SlackTokenChannel,
  call: (token: string) => Promise<T>,
  opts: WithFreshTokenOptions = {},
): Promise<T> {
  const prefix = opts.method ? `${opts.method}: ` : "";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TOKEN_REFRESH_TIMEOUT_MS;
  const initialDelayMs = opts.initialDelayMs ?? DEFAULT_TOKEN_REFRESH_INITIAL_DELAY_MS;
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_TOKEN_REFRESH_MAX_DELAY_MS;
  const startedAt = Date.now();
  let delayMs = initialDelayMs;
  let attempt = 0;

  while (true) {
    if (opts.signal?.aborted && !(opts.allowFirstAttemptWhenAborted && attempt === 0)) {
      throw new SlackApiError(`${prefix}停止要求により処理を中断した`, {
        code: "aborted",
        retryable: false,
      });
    }

    let token: string;
    try {
      token = (await source.getToken()).trim();
      if (!token) {
        throw new TokenReadError("トークンが空である", source.kind === "file");
      }
    } catch (e) {
      const retryableRead =
        source.kind === "file" && (e instanceof TokenReadError ? e.retryable : false);
      const err = new SlackApiError(
        `${prefix}トークン取得に失敗した (${e instanceof Error ? e.message : String(e)})`,
        { code: "token_read_error", retryable: false },
      );
      if (!retryableRead) {
        throw err;
      }
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        throw err;
      }
      attempt++;
      const waitMs = Math.min(delayMs, remaining);
      opts.onRetry?.({ code: "token_read_error", attempt, delayMs: waitMs, error: err });
      const ok = await sleepWithAbort(waitMs, opts.signal);
      if (!ok) {
        throw new SlackApiError(`${prefix}停止要求によりトークン再試行を中断した`, {
          code: "aborted",
          retryable: false,
        });
      }
      delayMs = Math.min(Math.max(1, delayMs) * 2, maxDelayMs);
      continue;
    }

    try {
      return await call(token);
    } catch (e) {
      const isInvalidAuth = e instanceof SlackApiError && e.code === "invalid_auth";
      if (source.kind !== "file" || !isInvalidAuth) {
        throw e;
      }
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        throw e;
      }
      attempt++;
      const waitMs = Math.min(delayMs, remaining);
      opts.onRetry?.({ code: "invalid_auth", attempt, delayMs: waitMs, error: e });
      const ok = await sleepWithAbort(waitMs, opts.signal);
      if (!ok) {
        throw new SlackApiError(`${prefix}停止要求によりトークン再試行を中断した`, {
          code: "aborted",
          retryable: false,
        });
      }
      delayMs = Math.min(Math.max(1, delayMs) * 2, maxDelayMs);
    }
  }
}

/**
 * Bun 標準の fetch を使った Slack App 互換 Web API クライアント。
 */
export class SlackWebClient {
  readonly apiBaseUrl: string;
  private readonly botTokenChannel: SlackTokenChannel;
  private readonly appTokenChannel: SlackTokenChannel;
  private readonly fetchFn: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly tokenRefreshTimeoutMs: number;
  private readonly tokenRefreshInitialDelayMs: number;
  private readonly tokenRefreshMaxDelayMs: number;
  private readonly signal?: AbortSignal;
  private readonly warn?: (msg: string) => void;

  constructor(opts: SlackWebClientOptions) {
    this.apiBaseUrl = opts.apiBaseUrl.replace(/\/+$/, "");
    this.botTokenChannel = toTokenChannel(opts.botToken, opts.botTokenSource);
    this.appTokenChannel = toTokenChannel(opts.appToken, opts.appTokenSource);
    this.fetchFn = opts.fetchFn ?? fetch;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.tokenRefreshTimeoutMs = opts.tokenRefreshTimeoutMs ?? DEFAULT_TOKEN_REFRESH_TIMEOUT_MS;
    this.tokenRefreshInitialDelayMs =
      opts.tokenRefreshInitialDelayMs ?? DEFAULT_TOKEN_REFRESH_INITIAL_DELAY_MS;
    this.tokenRefreshMaxDelayMs = opts.tokenRefreshMaxDelayMs ?? DEFAULT_TOKEN_REFRESH_MAX_DELAY_MS;
    this.signal = opts.signal;
    this.warn = opts.warn;
  }

  private async sendRequest(
    method: string,
    token: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const url = `${this.apiBaseUrl}/${method}`;
    let res: Response;
    try {
      // 送信中の HTTP リクエスト自体は停止要求で打ち切らず、requestTimeoutMs まで完了を待つ。
      res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (e) {
      throw new SlackApiError(
        `${method}: 通信に失敗した (${e instanceof Error ? e.message : String(e)})`,
        { code: "network_error", retryable: true },
      );
    }

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      const retryable = res.status >= 500 || res.status === 429;
      throw new SlackApiError(`${method}: JSON 応答の解析に失敗した (HTTP ${res.status})`, {
        code: "invalid_json",
        status: res.status,
        retryable,
      });
    }

    if (!res.ok) {
      const errCode =
        isRecord(data) && typeof data.error === "string" ? data.error : `http_${res.status}`;
      const retryable = res.status >= 500 || res.status === 429;
      throw new SlackApiError(`${method}: HTTP ${res.status} (${errCode})`, {
        code: errCode,
        status: res.status,
        retryable,
      });
    }

    if (!isRecord(data) || data.ok !== true) {
      const errCode =
        isRecord(data) && typeof data.error === "string" ? data.error : "unknown_error";
      const retryable =
        !FATAL_SLACK_ERRORS.has(errCode) &&
        (errCode === "internal_error" || errCode === "ratelimited");
      throw new SlackApiError(`${method}: Slack API エラー (${errCode})`, {
        code: errCode,
        status: res.status,
        retryable,
      });
    }

    return data;
  }

  private async callApi(
    method: string,
    tokenChannel: SlackTokenChannel,
    body: Record<string, unknown> = {},
    opts: { signal?: AbortSignal; allowFirstAttemptWhenAborted?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const retrySignal = resolveRetrySignal(this.signal, opts.signal);
    return await withFreshToken(tokenChannel, (token) => this.sendRequest(method, token, body), {
      method,
      timeoutMs: this.tokenRefreshTimeoutMs,
      initialDelayMs: this.tokenRefreshInitialDelayMs,
      maxDelayMs: this.tokenRefreshMaxDelayMs,
      signal: retrySignal,
      allowFirstAttemptWhenAborted: opts.allowFirstAttemptWhenAborted,
      onRetry: ({ code, attempt, delayMs }) => {
        this.warn?.(
          `${method}: ${code} のためトークンファイルを再読込し ${delayMs}ms 後に再試行する (attempt=${attempt})`,
        );
      },
    });
  }

  private async callWithRetry(
    method: string,
    tokenChannel: SlackTokenChannel,
    body: Record<string, unknown>,
    maxRetries = 2,
    retryDelayMs = 500,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const retrySignal = resolveRetrySignal(this.signal, signal);
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.callApi(method, tokenChannel, body, { signal });
      } catch (e) {
        lastError = e;
        if (!(e instanceof SlackApiError) || !e.retryable || attempt === maxRetries) {
          throw e;
        }
        const ok = await sleepWithAbort(retryDelayMs * 2 ** attempt, retrySignal);
        if (!ok) {
          throw new SlackApiError(`${method}: 停止要求により再試行を中断した`, {
            code: "aborted",
            retryable: false,
          });
        }
      }
    }
    throw lastError;
  }

  async authTest(signal?: AbortSignal): Promise<BotIdentity> {
    const data = await this.callApi("auth.test", this.botTokenChannel, {}, { signal });
    if (typeof data.user_id !== "string" || !data.user_id) {
      throw new SlackApiError("auth.test: user_id が応答に含まれていない", {
        code: "invalid_response",
        retryable: false,
      });
    }
    return {
      userId: data.user_id,
      botId: typeof data.bot_id === "string" && data.bot_id ? data.bot_id : null,
      userName: typeof data.user === "string" && data.user ? data.user : null,
    };
  }

  /** 起動時に接続先が未準備の間はバックオフ付きで auth.test をリトライする。 */
  async waitForAuthTest(
    opts: {
      initialDelayMs?: number;
      maxDelayMs?: number;
      signal?: AbortSignal;
      onRetry?: (err: unknown, delayMs: number) => void;
    } = {},
  ): Promise<BotIdentity> {
    const retrySignal = resolveRetrySignal(this.signal, opts.signal);
    const initialDelayMs = opts.initialDelayMs ?? 1000;
    const maxDelayMs = opts.maxDelayMs ?? 30_000;
    let delayMs = initialDelayMs;

    while (true) {
      if (retrySignal?.aborted) {
        throw new Error("auth.test 待機が中断された");
      }
      try {
        return await this.authTest(opts.signal);
      } catch (e) {
        if (e instanceof SlackApiError && !e.retryable) {
          throw e;
        }
        opts.onRetry?.(e, delayMs);
        const ok = await sleepWithAbort(delayMs, retrySignal);
        if (!ok) throw new Error("auth.test 待機が中断された");
        delayMs = Math.min(delayMs * 2, maxDelayMs);
      }
    }
  }

  async openSocketConnection(signal?: AbortSignal): Promise<string> {
    const data = await this.callApi("apps.connections.open", this.appTokenChannel, {}, { signal });
    if (typeof data.url !== "string" || !data.url) {
      throw new SlackApiError("apps.connections.open: url が応答に含まれていない", {
        code: "invalid_response",
        retryable: false,
      });
    }
    let parsedWs: URL;
    try {
      parsedWs = new URL(data.url);
    } catch {
      throw new SlackApiError(`apps.connections.open: 不正な WebSocket URL (${data.url})`, {
        code: "invalid_response",
        retryable: false,
      });
    }
    const apiProto = new URL(this.apiBaseUrl).protocol;
    if (apiProto === "https:" && parsedWs.protocol !== "wss:") {
      throw new SlackApiError(
        `apps.connections.open: HTTPS 接続時は wss:// の WebSocket URL が必要である (${parsedWs.protocol})`,
        { code: "insecure_ws_url", retryable: false },
      );
    }
    if (parsedWs.protocol !== "wss:" && parsedWs.protocol !== "ws:") {
      throw new SlackApiError(
        `apps.connections.open: 未対応の WebSocket スキーム (${parsedWs.protocol})`,
        { code: "invalid_response", retryable: false },
      );
    }
    return data.url;
  }

  async getThreadReplies(
    channel: string,
    ts: string,
    signal?: AbortSignal,
  ): Promise<SlackThreadMessage[]> {
    const messages: SlackThreadMessage[] = [];
    let cursor = "";

    for (let page = 0; page < 10; page++) {
      const body: Record<string, unknown> = { channel, ts, limit: 1000 };
      if (cursor) body.cursor = cursor;
      const data = await this.callWithRetry(
        "conversations.replies",
        this.botTokenChannel,
        body,
        2,
        500,
        signal,
      );
      if (Array.isArray(data.messages)) {
        for (const item of data.messages) {
          if (isRecord(item) && typeof item.ts === "string") {
            messages.push({
              ts: item.ts,
              ...(typeof item.user === "string" ? { user: item.user } : {}),
              ...(typeof item.bot_id === "string" ? { bot_id: item.bot_id } : {}),
              ...(typeof item.username === "string" ? { username: item.username } : {}),
              ...(typeof item.text === "string" ? { text: item.text } : {}),
              ...(typeof item.thread_ts === "string" ? { thread_ts: item.thread_ts } : {}),
              ...(typeof item.reply_count === "number" && Number.isFinite(item.reply_count)
                ? { reply_count: item.reply_count }
                : {}),
              ...(typeof item.url === "string" && item.url ? { url: item.url } : {}),
              ...(typeof item.details === "string" && item.details
                ? { details: item.details }
                : isRecord(item.details)
                  ? { details: item.details }
                  : {}),
              ...(typeof item.source_kind === "string" && item.source_kind
                ? { source_kind: item.source_kind }
                : {}),
              ...(typeof item.alert_status === "string" && item.alert_status
                ? { alert_status: item.alert_status }
                : {}),
              ...(typeof item.level === "string" && item.level ? { level: item.level } : {}),
            });
          }
        }
      }
      const nextCursor =
        isRecord(data.response_metadata) && typeof data.response_metadata.next_cursor === "string"
          ? data.response_metadata.next_cursor.trim()
          : "";
      if (!data.has_more || !nextCursor) break;
      cursor = nextCursor;
    }

    return messages;
  }

  async postMessage(
    params: {
      channel: string;
      thread_ts?: string;
      text: string;
    },
    signal?: AbortSignal,
  ): Promise<{ channel: string; ts: string }> {
    const body: Record<string, unknown> = {
      channel: params.channel,
      text: params.text,
    };
    if (params.thread_ts) body.thread_ts = params.thread_ts;
    // chat.postMessage は副作用があり冪等キーが無いため、通信エラー時の自動再送による重複投稿を防ぐ。
    // ただし invalid_auth / 一時的トークン読込エラーはサーバーに保存されないため withFreshToken 内で再試行される。
    // また停止要求後も初回送信自体は完了を待ち、長時間リトライ待ちに入る場合のみ中断する。
    const data = await this.callApi("chat.postMessage", this.botTokenChannel, body, {
      signal,
      allowFirstAttemptWhenAborted: true,
    });
    return {
      channel: typeof data.channel === "string" ? data.channel : params.channel,
      ts: typeof data.ts === "string" ? data.ts : "",
    };
  }

  private async updateReaction(
    method: "reactions.add" | "reactions.remove",
    params: { channel: string; timestamp: string; name: string },
    opts: { signal?: AbortSignal; allowFirstAttemptWhenAborted?: boolean } = {},
  ): Promise<void> {
    await this.callApi(
      method,
      this.botTokenChannel,
      { channel: params.channel, timestamp: params.timestamp, name: params.name },
      opts,
    );
  }

  async addReaction(
    params: { channel: string; timestamp: string; name: string },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.updateReaction("reactions.add", params, { signal });
  }

  async removeReaction(
    params: { channel: string; timestamp: string; name: string },
    signal?: AbortSignal,
  ): Promise<void> {
    // 停止要求後も受付時に付けたリアクションの初回解除送信は試みる。
    await this.updateReaction("reactions.remove", params, {
      signal,
      allowFirstAttemptWhenAborted: true,
    });
  }
}

export interface SocketModeClientOptions {
  client: SlackWebClient;
  onEvent: (event: SlackEvent) => void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  pingIntervalMs?: number;
  inactivityTimeoutMs?: number;
  helloTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  minStableConnectionMs?: number;
  createWebSocket?: (url: string) => WebSocket;
}

interface ConnectOutcome {
  helloReceived: boolean;
  disconnectRequested: boolean;
}

type PingableWebSocket = WebSocket & { ping?: () => void };

/**
 * Slack Socket Mode WebSocket クライアント。
 * - apps.connections.open が返した URL へそのまま直接接続する
 * - hello 受信・events_api の envelope_id ack 応答・ping 維持
 * - disconnect 受信・切断・無通信タイムアウト時の指数バックオフ付き再接続
 */
export class SocketModeClient {
  private readonly client: SlackWebClient;
  private readonly onEvent: (event: SlackEvent) => void;
  private readonly log: (msg: string) => void;
  private readonly warn: (msg: string) => void;
  private readonly pingIntervalMs: number;
  private readonly inactivityTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly minStableConnectionMs: number;
  private readonly createWebSocket: (url: string) => WebSocket;

  private stopController = new AbortController();
  private activeWs: WebSocket | null = null;
  private stopped = false;

  constructor(opts: SocketModeClientOptions) {
    this.client = opts.client;
    this.onEvent = opts.onEvent;
    this.log = opts.log ?? (() => {});
    this.warn = opts.warn ?? (() => {});
    this.pingIntervalMs = opts.pingIntervalMs ?? 25_000;
    this.inactivityTimeoutMs = opts.inactivityTimeoutMs ?? 90_000;
    this.helloTimeoutMs = opts.helloTimeoutMs ?? 15_000;
    this.initialBackoffMs = opts.initialBackoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.minStableConnectionMs = opts.minStableConnectionMs ?? 10_000;
    this.createWebSocket = opts.createWebSocket ?? ((url) => new WebSocket(url));
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopController.abort();
    const ws = this.activeWs;
    if (ws) {
      try {
        ws.close(1000, "shutdown");
      } catch {}
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.stopController = new AbortController();
    let backoffMs = this.initialBackoffMs;

    while (!this.stopped) {
      let wsUrl: string;
      try {
        wsUrl = await this.client.openSocketConnection(this.stopController.signal);
      } catch (e) {
        if (this.stopped || (e instanceof SlackApiError && e.code === "aborted")) {
          break;
        }
        if (e instanceof SlackApiError && !e.retryable) {
          throw e;
        }
        this.warn(
          `apps.connections.open に失敗 (${e instanceof Error ? e.message : String(e)})。${backoffMs}ms 後に再試行する`,
        );
        const ok = await sleepWithAbort(backoffMs, this.stopController.signal);
        if (!ok) break;
        backoffMs = Math.min(backoffMs * 2, this.maxBackoffMs);
        continue;
      }

      if (this.stopped) break;

      const attemptStartedAt = Date.now();
      const outcome = await this.connectOnce(wsUrl);
      if (this.stopped) break;

      if (outcome.helloReceived && Date.now() - attemptStartedAt >= this.minStableConnectionMs) {
        backoffMs = this.initialBackoffMs;
      }

      const jitter = Math.floor(backoffMs * 0.2 * Math.random());
      const waitMs = backoffMs + jitter;
      if (outcome.disconnectRequested) {
        this.log(`disconnect 指示により ${waitMs}ms 後に再接続する`);
      } else {
        this.warn(`Socket Mode 切断。${waitMs}ms 後に再接続する`);
      }
      const ok = await sleepWithAbort(waitMs, this.stopController.signal);
      if (!ok) break;
      backoffMs = Math.min(backoffMs * 2, this.maxBackoffMs);
    }
  }

  private async connectOnce(wsUrl: string): Promise<ConnectOutcome> {
    return await new Promise<ConnectOutcome>((resolve) => {
      let settled = false;
      let helloReceived = false;
      let disconnectRequested = false;

      let ws: WebSocket;
      try {
        ws = this.createWebSocket(wsUrl);
      } catch (e) {
        this.warn(`WebSocket 初期化に失敗: ${e instanceof Error ? e.message : String(e)}`);
        resolve({ helloReceived: false, disconnectRequested: false });
        return;
      }
      this.activeWs = ws;

      let helloTimer: ReturnType<typeof setTimeout> | undefined;
      let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
      let pingTimer: ReturnType<typeof setInterval> | undefined;

      const clearTimers = () => {
        if (helloTimer) clearTimeout(helloTimer);
        if (inactivityTimer) clearTimeout(inactivityTimer);
        if (pingTimer) clearInterval(pingTimer);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (this.activeWs === ws) this.activeWs = null;
        resolve({ helloReceived, disconnectRequested });
      };

      const closeSocket = (code = 1000, reason = "reconnect") => {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(code, reason);
          }
        } catch {}
        finish();
      };

      const resetInactivity = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        if (this.inactivityTimeoutMs > 0) {
          inactivityTimer = setTimeout(() => {
            this.warn(
              `Socket Mode 無通信タイムアウト (${this.inactivityTimeoutMs}ms) のため切断する`,
            );
            closeSocket(4000, "inactivity_timeout");
          }, this.inactivityTimeoutMs);
        }
      };

      if (this.helloTimeoutMs > 0) {
        helloTimer = setTimeout(() => {
          if (!helloReceived) {
            this.warn(`Socket Mode hello タイムアウト (${this.helloTimeoutMs}ms)`);
            closeSocket(4001, "hello_timeout");
          }
        }, this.helloTimeoutMs);
      }
      resetInactivity();

      ws.addEventListener("open", () => {
        resetInactivity();
        if (this.pingIntervalMs > 0) {
          pingTimer = setInterval(() => {
            const pws = ws as PingableWebSocket;
            if (ws.readyState === WebSocket.OPEN && typeof pws.ping === "function") {
              try {
                pws.ping();
              } catch {}
            }
          }, this.pingIntervalMs);
        }
      });

      ws.addEventListener("pong", () => {
        resetInactivity();
      });

      ws.addEventListener("message", (ev) => {
        resetInactivity();
        const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
        let msg: unknown;
        try {
          msg = JSON.parse(raw);
        } catch {
          this.warn("Socket Mode: JSON でないメッセージを受信した");
          return;
        }
        if (!isRecord(msg) || typeof msg.type !== "string") return;

        if (msg.type === "hello") {
          helloReceived = true;
          if (helloTimer) clearTimeout(helloTimer);
          this.log("Socket Mode hello を受信した");
          return;
        }

        if (msg.type === "disconnect") {
          disconnectRequested = true;
          const reason = typeof msg.reason === "string" ? msg.reason : "unknown";
          this.log(`Socket Mode disconnect を受信した (reason=${reason})`);
          closeSocket(1000, "server_disconnect");
          return;
        }

        if (msg.type === "events_api") {
          if (typeof msg.envelope_id === "string" && msg.envelope_id) {
            try {
              ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
            } catch (e) {
              this.warn(`ack 送信失敗: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
          const payload = msg.payload;
          if (
            isRecord(payload) &&
            payload.type === "event_callback" &&
            isRecord(payload.event) &&
            typeof payload.event.type === "string"
          ) {
            try {
              this.onEvent(payload.event as SlackEvent);
            } catch (e) {
              this.warn(`イベント処理エラー: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
        }
      });

      ws.addEventListener("error", () => {
        this.warn("Socket Mode WebSocket エラー");
        finish();
      });

      ws.addEventListener("close", () => {
        finish();
      });
    });
  }
}
