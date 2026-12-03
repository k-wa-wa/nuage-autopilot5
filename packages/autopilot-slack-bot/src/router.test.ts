import { describe, expect, test } from "bun:test";
import {
  type BotIdentity,
  DEFAULT_ROUTE_RULES,
  EventRouter,
  type RouteContext,
  type RouteRule,
} from "./router.ts";

const identity: BotIdentity = {
  userId: "U_BOT_DYNAMIC",
  botId: "B_BOT_DYNAMIC",
  userName: "autopilot-bot",
};

function makeCtx(): RouteContext {
  return {
    identity,
  };
}

describe("EventRouter", () => {
  test("app_mention は親投稿・スレッド内どちらも対象にする", () => {
    const router = new EventRouter();
    const ctx = makeCtx();

    const parent = router.route(
      { type: "app_mention", channel: "C01", user: "U_HUMAN", ts: "100.1", text: "<@U_BOT> hi" },
      ctx,
    );
    expect(parent).toMatchObject({
      kind: "app_mention",
      channel: "C01",
      threadTs: "100.1",
      messageTs: "100.1",
    });

    const reply = router.route(
      {
        type: "app_mention",
        channel: "C01",
        user: "U_HUMAN",
        ts: "100.2",
        thread_ts: "100.1",
        text: "<@U_BOT> check",
      },
      ctx,
    );
    expect(reply).toMatchObject({
      kind: "app_mention",
      channel: "C01",
      threadTs: "100.1",
      messageTs: "100.2",
    });
  });

  test("参加済みスレッドであってもメンション無し message や別 bot 宛て投稿には反応しない", () => {
    const router = new EventRouter();
    const ctx = makeCtx();

    expect(
      router.route(
        {
          type: "app_mention",
          channel: "C01",
          user: "U_HUMAN",
          ts: "100.1",
          text: "<@U_BOT_DYNAMIC> 調べて",
        },
        ctx,
      )?.kind,
    ).toBe("app_mention");

    // 同じスレッドでのメンション無し人間投稿は無視する
    expect(
      router.route(
        {
          type: "message",
          channel: "C01",
          user: "U_HUMAN",
          ts: "100.3",
          thread_ts: "100.1",
          text: "ログも見せて",
        },
        ctx,
      ),
    ).toBeNull();

    // 同じスレッドで別 bot に宛てた通常メッセージも無視する
    expect(
      router.route(
        {
          type: "message",
          channel: "C01",
          user: "U_HUMAN",
          ts: "100.4",
          thread_ts: "100.1",
          text: "<@U_ECHO_BOT> echoして",
        },
        ctx,
      ),
    ).toBeNull();

    // 未参加スレッドの通常メッセージも無視する
    expect(
      router.route(
        {
          type: "message",
          channel: "C01",
          user: "U_HUMAN",
          ts: "200.2",
          thread_ts: "200.1",
          text: "雑談",
        },
        ctx,
      ),
    ).toBeNull();
  });

  test("自分自身・他の bot・subtype 付きメッセージには反応しない", () => {
    const router = new EventRouter();
    const ctx = makeCtx();

    expect(
      router.route(
        {
          type: "message",
          channel: "C01",
          user: "U_BOT_DYNAMIC",
          ts: "100.2",
          thread_ts: "100.1",
          text: "self",
        },
        ctx,
      ),
    ).toBeNull();
    expect(
      router.route(
        {
          type: "message",
          channel: "C01",
          user: "U_OTHER_BOT",
          bot_id: "B_ALERT",
          ts: "100.3",
          thread_ts: "100.1",
          text: "[firing]",
        },
        ctx,
      ),
    ).toBeNull();
    expect(
      router.route(
        {
          type: "app_mention",
          channel: "C01",
          user: "U_OTHER_BOT",
          bot_id: "B_OTHER",
          ts: "100.4",
          text: "<@U_BOT_DYNAMIC> loop",
        },
        ctx,
      ),
    ).toBeNull();
    expect(
      router.route(
        {
          type: "message",
          channel: "C01",
          user: "U_HUMAN",
          subtype: "message_changed",
          ts: "100.5",
          thread_ts: "100.1",
          text: "edited",
        },
        ctx,
      ),
    ).toBeNull();
  });

  test("同一 ts で message と app_mention が両方来ても配信順に関わらず app_mention のみ 1 回処理する", () => {
    const router = new EventRouter();
    const ctx = makeCtx();

    // 1. 親投稿で message -> app_mention の順（monitoring-pwa hub.go と同順）
    const evMsg = {
      type: "message",
      channel: "C01",
      user: "U_HUMAN",
      ts: "300.1",
      text: "<@U_BOT_DYNAMIC> 調べて",
    };
    const evMention = { ...evMsg, type: "app_mention" };
    expect(router.route(evMsg, ctx)).toBeNull();
    expect(router.route(evMention, ctx)?.kind).toBe("app_mention");
    // 再送は重複排除される
    expect(router.route(evMention, ctx)).toBeNull();

    // 2. スレッド内で message -> app_mention の順
    const evThreadMsg = {
      type: "message",
      channel: "C01",
      user: "U_HUMAN",
      ts: "400.2",
      thread_ts: "400.1",
      text: "<@U_BOT_DYNAMIC> 追加確認",
    };
    const evThreadMention = { ...evThreadMsg, type: "app_mention" };
    expect(router.route(evThreadMsg, ctx)).toBeNull();
    expect(router.route(evThreadMention, ctx)?.kind).toBe("app_mention");
    expect(router.route(evThreadMention, ctx)).toBeNull();

    // 3. app_mention -> message の順
    const evReverseMention = {
      type: "app_mention",
      channel: "C01",
      user: "U_HUMAN",
      ts: "400.3",
      thread_ts: "400.1",
      text: "<@U_BOT_DYNAMIC> もう一度",
    };
    const evReverseMsg = { ...evReverseMention, type: "message" };
    expect(router.route(evReverseMention, ctx)?.kind).toBe("app_mention");
    expect(router.route(evReverseMsg, ctx)).toBeNull();
  });

  test("拡張ルールを差し込むことで将来の自動発火へ広げられる", () => {
    const alertRule: RouteRule = (ev) => {
      if (
        ev.type === "message" &&
        ev.channel === "C_ALERT" &&
        ev.text?.includes("[firing]") &&
        ev.ts
      ) {
        return {
          kind: "app_mention",
          channel: ev.channel,
          threadTs: ev.thread_ts || ev.ts,
          messageTs: ev.ts,
          event: ev,
        };
      }
      return null;
    };
    const router = new EventRouter({ rules: [...DEFAULT_ROUTE_RULES, alertRule] });
    const res = router.route(
      {
        type: "message",
        channel: "C_ALERT",
        user: "U_HUMAN",
        ts: "500.1",
        text: "[firing] HighMemory",
      },
      makeCtx(),
    );
    expect(res?.messageTs).toBe("500.1");
  });

  test("hasProcessedMessage が true のイベントは再起動後の再配信でも除外する", () => {
    const router = new EventRouter();
    const ctx: RouteContext = {
      identity,
      hasProcessedMessage: (_ch, threadTs, msgTs) => threadTs === "100.1" && msgTs === "100.2",
    };

    expect(
      router.route(
        {
          type: "app_mention",
          channel: "C01",
          user: "U_HUMAN",
          ts: "100.2",
          thread_ts: "100.1",
          text: "<@U_BOT_DYNAMIC> もう処理済み",
        },
        ctx,
      ),
    ).toBeNull();

    expect(
      router.route(
        {
          type: "app_mention",
          channel: "C01",
          user: "U_HUMAN",
          ts: "100.3",
          thread_ts: "100.1",
          text: "<@U_BOT_DYNAMIC> 未処理の返信",
        },
        ctx,
      )?.messageTs,
    ).toBe("100.3");
  });

  test("DM (channel_type=im) の直下投稿とスレッド内返信を対象にし、公開チャンネルは無視する", () => {
    const router = new EventRouter();
    const ctx = makeCtx();

    // DM 直下（thread_ts 無し）-> threadTs = event.ts
    const dmRoot = router.route(
      {
        type: "message",
        channel: "D01",
        channel_type: "im",
        user: "U_HUMAN",
        ts: "600.1",
        text: "Pod が落ちているみたい",
      },
      ctx,
    );
    expect(dmRoot).toMatchObject({
      kind: "dm_message",
      channel: "D01",
      threadTs: "600.1",
      messageTs: "600.1",
    });

    // DM スレッド内返信（thread_ts あり）-> threadTs = event.thread_ts
    const dmReply = router.route(
      {
        type: "message",
        channel: "D01",
        channel_type: "im",
        user: "U_HUMAN",
        ts: "600.2",
        thread_ts: "600.1",
        text: "ログも見て",
      },
      ctx,
    );
    expect(dmReply).toMatchObject({
      kind: "dm_message",
      channel: "D01",
      threadTs: "600.1",
      messageTs: "600.2",
    });

    // DM でも自分自身・他 bot・subtype 付きは無視する
    expect(
      router.route(
        {
          type: "message",
          channel: "D01",
          channel_type: "im",
          user: "U_BOT_DYNAMIC",
          ts: "600.3",
          thread_ts: "600.1",
          text: "self reply",
        },
        ctx,
      ),
    ).toBeNull();
    expect(
      router.route(
        {
          type: "message",
          channel: "D01",
          channel_type: "im",
          user: "U_OTHER_BOT",
          bot_id: "B_OTHER",
          ts: "600.4",
          text: "bot message",
        },
        ctx,
      ),
    ).toBeNull();
    expect(
      router.route(
        {
          type: "message",
          channel: "D01",
          channel_type: "im",
          user: "U_HUMAN",
          subtype: "message_changed",
          ts: "600.5",
          text: "edited",
        },
        ctx,
      ),
    ).toBeNull();

    // 公開チャンネル・プライベートチャンネル・グループ DM の通常メッセージは無視する
    for (const chType of ["channel", "group", "mpim"] as const) {
      expect(
        router.route(
          {
            type: "message",
            channel: "C_PUB",
            channel_type: chType,
            user: "U_HUMAN",
            ts: "700.1",
            text: "通常の会話",
          },
          ctx,
        ),
      ).toBeNull();
    }
  });

  test("DM 内でメンション付き投稿により message と app_mention の両方が届いても 1 回のみ処理する", () => {
    const router = new EventRouter();
    const ctx = makeCtx();

    // 1. message (channel_type=im) -> app_mention の順
    const dmMsg = {
      type: "message",
      channel: "D01",
      channel_type: "im",
      user: "U_HUMAN",
      ts: "800.1",
      text: "<@U_BOT_DYNAMIC> 確認して",
    };
    const dmMention = { ...dmMsg, type: "app_mention" };
    expect(router.route(dmMsg, ctx)?.kind).toBe("dm_message");
    expect(router.route(dmMention, ctx)).toBeNull();

    // 2. app_mention -> message (channel_type=im) の順
    const dmMention2 = {
      type: "app_mention",
      channel: "D01",
      channel_type: "im",
      user: "U_HUMAN",
      ts: "800.2",
      thread_ts: "800.1",
      text: "<@U_BOT_DYNAMIC> 続けて",
    };
    const dmMsg2 = { ...dmMention2, type: "message" };
    expect(router.route(dmMention2, ctx)?.kind).toBe("app_mention");
    expect(router.route(dmMsg2, ctx)).toBeNull();
  });
});
