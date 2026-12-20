import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FakeWorld, fakeWorld, git, runMain, spawnMain, tempRepo } from "./testing/helpers.ts";

/**
 * autopilot-run を別プロセスで丸ごと動かすテスト。
 * 本物の git（origin は bare リポジトリ）と、偽の claude / agy / gh を使う。
 */

const TIMEOUT = 30_000;

interface Env {
  repo: ReturnType<typeof tempRepo>;
  world: FakeWorld;
  home: string;
  dir: string;
}

let env: Env;
afterEach(() => env?.repo.cleanup());

function setup(opts: { branch?: string; request?: boolean; agents?: string[] } = {}): Env {
  const repo = tempRepo(opts.branch);
  const world = fakeWorld(repo.root, opts.agents);
  const home = join(repo.root, "home");
  mkdirSync(home);
  const dir = join(repo.work, ".autopilot");
  if (opts.request !== false) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "request.md"), "# 目的\nREADME に一行足す\n");
  }
  env = { repo, world, home, dir };
  return env;
}

const main = (args: string[], extra: Record<string, string> = {}) =>
  runMain(["--impl", "claude", "--reviewers", "agy", ...args], {
    cwd: env.repo.work,
    world: env.world,
    home: env.home,
    env: extra,
  });

const read = (name: string) => readFileSync(join(env.dir, name), "utf8");
const status = () => read("status").trim();

// 既存のケースは main() で担当を明示する。ここでは引数なしの運用設定も検証する。
const configuredMain = (args: string[] = ["--local"]) =>
  runMain(args, { cwd: env.repo.work, world: env.world, home: env.home });

describe("既定の担当と Codex", () => {
  test(
    "指定なしでは実装 agy、レビュー claude の 1 担当で動く",
    async () => {
      setup();
      env.world.scripts({
        agy: { implement: ["commit"], fix: [], summarize: ["result"] },
        claude: { review: ["say:判定: must なし"] },
      });
      expect((await configuredMain()).code).toBe(0);
      expect(env.world.calls().map((c) => `${c.name}:${c.kind}`)).toEqual([
        "agy:implement",
        "claude:review",
        "agy:fix",
        "agy:summarize",
      ]);
    },
    TIMEOUT,
  );

  test(
    "利用不能なら Codex に切り替え、本文を保存し、修正では成功した Codex の会話を再開する",
    async () => {
      setup({ agents: ["agy", "claude", "codex"] });
      env.world.scripts({
        agy: { implement: ["unavailable"] },
        claude: { review: ["unavailable"] },
        codex: {
          implement: ["commit"],
          review: ["say:判定: must なし\n確かめたこと: 差分"],
          fix: [],
          summarize: ["result"],
        },
      });
      expect((await configuredMain()).code).toBe(0);
      expect(env.world.calls().map((c) => `${c.name}:${c.kind}`)).toEqual([
        "agy:implement",
        "codex:implement",
        "claude:review",
        "codex:review",
        "codex:fix",
        "codex:summarize",
      ]);
      const fix = env.world.calls().find((c) => c.kind === "fix")!;
      expect(fix.args).toContain("resume");
      expect(fix.args).toContain("codex-conv-1");
      const review = env.world.calls().find((c) => c.name === "codex" && c.kind === "review")!;
      expect(review.args).not.toContain("resume");
      expect(read("review-1-claude.md")).toContain("判定: must なし\n確かめたこと: 差分");
      expect(read("result.md")).toBe("要約\n");
    },
    TIMEOUT,
  );

  test(
    "models.yaml の担当順を使い、--impl codex / --reviewers codex で独立に上書きできる",
    async () => {
      setup({ agents: ["agy", "claude", "codex"] });
      writeFileSync(
        join(env.home, "models.yaml"),
        "roles:\n  impl: [claude, agy]\n  review: [agy]\ncodex:\n  high: [x@high]\n",
      );
      env.world.scripts({
        codex: {
          implement: ["commit"],
          review: ["say:判定: must なし"],
          fix: [],
          summarize: ["result"],
        },
      });
      expect(
        (await configuredMain(["--local", "--impl", "codex", "--reviewers", "codex"])).code,
      ).toBe(0);
      expect(env.world.calls().every((c) => c.name === "codex")).toBe(true);
      expect(env.world.calls()[0]!.args).toContain('model_reasoning_effort="high"');
      expect(read("review-1-codex.md")).toContain("判定: must なし");
    },
    TIMEOUT,
  );

  test(
    "roles だけを設定しても反映され、モデル名の定義は必須にしない",
    async () => {
      setup();
      writeFileSync(join(env.home, "models.yaml"), "roles:\n  impl: [claude]\n  review: [agy]\n");
      env.world.scripts({
        claude: { implement: ["commit"], fix: [], summarize: ["result"] },
        agy: { review: ["say:判定: must なし"] },
      });
      expect((await configuredMain()).code).toBe(0);
      expect(env.world.calls()[0]!.name).toBe("claude");
      expect(env.world.calls()[1]!.name).toBe("agy");
    },
    TIMEOUT,
  );

  for (const changed of [false, true]) {
    test(
      changed
        ? "変更後の利用不能では代替 CLI を起動しない"
        : "通常の異常終了では代替 CLI を起動しない",
      async () => {
        setup({ agents: ["agy", "claude", "codex"] });
        env.world.scripts({ agy: { implement: changed ? ["commit", "unavailable"] : ["fail"] } });
        expect((await configuredMain()).code).toBe(1);
        expect(env.world.calls().map((c) => c.name)).toEqual(["agy"]);
      },
      TIMEOUT,
    );
  }
});

describe("--local", () => {
  test(
    "実装 → レビュー → 要約まで進み、done で終わる",
    async () => {
      setup();
      env.world.scripts({
        claude: { implement: ["commit"], fix: [], summarize: ["result"] },
        agy: { review: ["say:指摘なし"] },
      });
      const r = await main(["--local"], { ORCA_PANE_KEY: "pane", ORCA_AGENT_HOOK_PORT: "1" });
      expect(r.code).toBe(0);
      expect(status()).toBe("done");
      expect(read("result.md")).toBe("要約\n");
      expect(read("review-1-agy.md")).toContain("指摘なし\n");
      expect(env.world.calls().map((c) => `${c.name}:${c.kind}`)).toEqual([
        "claude:implement",
        "agy:review",
        "claude:fix",
        "claude:summarize",
      ]);
      expect(existsSync(join(env.dir, "run.pid"))).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "裏のエージェントには ORCA_* を渡さない（窓口に通知が鳴らない）",
    async () => {
      setup();
      env.world.scripts({ claude: { implement: ["commit"] }, agy: { review: ["say:指摘なし"] } });
      await main(["--local"], { ORCA_PANE_KEY: "pane", ORCA_AGENT_HOOK_TOKEN: "t" });
      const calls = env.world.calls();
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect(c.orca).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "エージェントが git add -A しても .autopilot/ はコミットされない",
    async () => {
      setup();
      env.world.scripts({ claude: { implement: ["commit"] }, agy: { review: ["say:指摘なし"] } });
      await main(["--local"]);
      const files = git(env.repo.work, "log", "--name-only", "--format=", "main..HEAD");
      expect(files).toMatch(/work-.*\.txt/);
      expect(files).not.toContain(".autopilot");
    },
    TIMEOUT,
  );

  test(
    "commit されなければ failed で終わり、窓口が読む result.md は残す",
    async () => {
      setup();
      env.world.scripts({ claude: { implement: [] }, agy: { review: ["say:指摘なし"] } });
      const r = await main(["--local"]);
      expect(r.code).toBe(1);
      expect(status()).toBe("failed: 何も commit されなかった");
      expect(read("result.md")).toContain("要約は書かれなかった");
    },
    TIMEOUT,
  );

  test(
    "前回の result.md 等は始める前に history/ へ退避し、今回の実行に混ぜない",
    async () => {
      setup();
      writeFileSync(join(env.dir, "result.md"), "前回の要約\n");
      writeFileSync(join(env.dir, "needs-human.md"), "前回の引き継ぎ\n");
      writeFileSync(join(env.dir, "review-2-claude.md"), "前回のレビュー2\n");
      writeFileSync(join(env.dir, "gate-1-e2e.md"), "前回のゲート\n");
      writeFileSync(join(env.dir, "decisions.md"), "引き継ぐ判断\n");
      env.world.scripts({ claude: { implement: [] }, agy: { review: ["say:指摘なし"] } });
      await main(["--local"]);
      expect(read("result.md")).not.toContain("前回の要約");
      expect(existsSync(join(env.dir, "needs-human.md"))).toBe(false);
      expect(existsSync(join(env.dir, "review-2-claude.md"))).toBe(false);
      expect(existsSync(join(env.dir, "gate-1-e2e.md"))).toBe(false);
      expect(read("decisions.md")).toBe("引き継ぐ判断\n");
      const historyDirs = readdirSync(join(env.dir, "history"));
      expect(historyDirs).toHaveLength(1);
      expect(
        readFileSync(join(env.dir, "history", historyDirs[0]!, "review-2-claude.md"), "utf8"),
      ).toBe("前回のレビュー2\n");
    },
    TIMEOUT,
  );
});

describe("修正担当は実装担当の会話を引き継ぐ", () => {
  const argsOf = (kind: string) =>
    env.world
      .calls()
      .filter((c) => c.kind === kind)
      .map((c) => c.args);

  test(
    "claude: 実装で決めた会話 ID を、修正で --resume に渡す",
    async () => {
      setup();
      env.world.scripts({
        claude: { implement: ["commit"], fix: [["commit"], []], summarize: ["result"] },
        agy: { review: ["say:判定: must あり"] },
      });
      const r = await main(["--local"]);
      expect(r.code).toBe(0);
      const impl = argsOf("implement")[0]!;
      const id = impl[impl.indexOf("--session-id") + 1];
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      for (const fix of argsOf("fix")) expect(fix.join(" ")).toContain(`--resume ${id}`);
      expect(argsOf("fix")).toHaveLength(2);
    },
    TIMEOUT,
  );

  test(
    "agy: JSON の出力から会話 ID を読んで修正に渡し、run.log には本文を書く",
    async () => {
      setup();
      env.world.scripts({
        agy: { implement: ["commit", "say:実装した"], fix: [], summarize: ["result"] },
        claude: { review: ["say:判定: must あり"] },
      });
      const r = await main(["--local", "--impl", "agy"]);
      expect(r.code).toBe(0);
      expect(argsOf("implement")[0]?.join(" ")).toContain("--output-format json");
      expect(argsOf("fix")[0]?.join(" ")).toContain("--conversation agy-conv-1");
      const log = read("run.log");
      expect(log).toContain("実装した\n");
      expect(log).not.toContain("conversation_id");
      expect(log).toContain("(会話 agy-conv-1 の続き)");
    },
    TIMEOUT,
  );
});

describe("起動前の確認", () => {
  test(
    "request.md が無ければ起動しない",
    async () => {
      setup({ request: false });
      const r = await main(["--local"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("request.md");
      expect(env.world.calls()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "既定ブランチの上では起動しない",
    async () => {
      setup({ branch: "main" });
      const r = await main(["--local"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("既定ブランチ");
      expect(env.world.calls()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "既定担当の CLI が無ければ起動しない",
    async () => {
      setup({ agents: ["claude"] });
      const r = await runMain(["--local"], {
        cwd: env.repo.work,
        world: env.world,
        home: env.home,
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("CLI が PATH にない: agy");
    },
    TIMEOUT,
  );

  test(
    "status は実行中でないことと最後の段階を返す",
    async () => {
      setup();
      writeFileSync(join(env.dir, "status"), "done\n");
      const r = await main(["status"]);
      expect(r.stdout).toBe("status: done\nrunning: no\n");
    },
    TIMEOUT,
  );

  test(
    "status は実行中に running: <PID> を返す",
    async () => {
      setup();
      env.world.scripts({ claude: { implement: ["hang"] }, agy: { review: ["say:指摘なし"] } });
      const p = spawnMain(["--local", "--impl", "claude", "--reviewers", "agy"], {
        cwd: env.repo.work,
        world: env.world,
        home: env.home,
      });

      const gcFile = join(env.world.stateDir, "grandchild.pid");
      for (let i = 0; i < 200 && !existsSync(gcFile); i++) await Bun.sleep(50);

      const r = await main(["status"]);
      expect(r.stdout).toMatch(/^status: .+\nrunning: \d+\n$/);

      await main(["stop"]);
      await p.exited;
    },
    TIMEOUT,
  );
});

describe("stop", () => {
  test(
    "実行中のエージェントを孫プロセスごと止め、stopped にする",
    async () => {
      setup();
      env.world.scripts({ claude: { implement: ["hang"] }, agy: { review: ["say:指摘なし"] } });
      const p = spawnMain(["--local", "--impl", "claude", "--reviewers", "agy"], {
        cwd: env.repo.work,
        world: env.world,
        home: env.home,
      });

      const gcFile = join(env.world.stateDir, "grandchild.pid");
      for (let i = 0; i < 200 && !existsSync(gcFile); i++) await Bun.sleep(50);
      const grandchild = Number(readFileSync(gcFile, "utf8"));

      const s = await main(["stop"]);
      expect(s.stdout).toContain("停止した");
      expect(await p.exited).toBe(143);
      expect(status()).toBe("stopped: 人間が停止した");
      expect(existsSync(join(env.dir, "run.pid"))).toBe(false);

      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        try {
          process.kill(grandchild, 0);
          await Bun.sleep(50);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    },
    TIMEOUT,
  );
});

describe("PR モード", () => {
  test(
    "PR を作り、CI が通ったらレビューして done で終わる",
    async () => {
      setup();
      env.world.scripts({
        claude: { implement: ["commit", "push", "pr"], fix: [], summarize: ["result"] },
        agy: { review: ["say:指摘なし"] },
      });
      env.world.checks([["pass", "skipping"]]);
      const r = await main([]);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(status()).toBe("done");
      expect(read("run.log")).toContain("PR #7");
      expect(env.world.ghLog()).toContain("pr checks 7 --json bucket");
    },
    TIMEOUT,
  );

  test(
    "CI が落ちたらログを渡して直させ、次のラウンドで CI を待ち直す",
    async () => {
      setup();
      env.world.scripts({
        claude: {
          implement: ["commit", "push", "pr"],
          fix: [["commit", "push"], []],
          summarize: ["result"],
        },
        agy: { review: ["say:指摘なし"] },
      });
      env.world.checks([["fail"], ["pass"]]);
      const r = await main([]);
      expect(r.code).toBe(0);
      expect(status()).toBe("done");
      expect(read("ci-fail-1.log")).toContain("test failed");
      const fixes = env.world.calls().filter((c) => c.kind === "fix");
      expect(fixes[0]?.prompt).toContain(".autopilot/ci-fail-1.log");
      expect(fixes[1]?.prompt).not.toContain("ci-fail");
      expect(env.world.ghLog().some((l) => l.startsWith("run list --commit "))).toBe(true);
    },
    TIMEOUT,
  );

  test(
    "gh の認証が無ければ、実装担当を起動する前に gh の出力を付けて拒否する",
    async () => {
      setup();
      env.world.scripts({ claude: { implement: ["commit"] }, agy: { review: ["say:指摘なし"] } });
      const r = await main([], { FAKE_GH_NO_AUTH: "1" });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("gh auth login");
      expect(env.world.calls()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "PR が作られなければ failed",
    async () => {
      setup();
      env.world.scripts({
        claude: { implement: ["commit", "push"] },
        agy: { review: ["say:指摘なし"] },
      });
      const r = await main([]);
      expect(r.code).toBe(1);
      expect(status()).toBe("failed: PR が作られなかった");
    },
    TIMEOUT,
  );
});

describe("--from review", () => {
  /** 実装は済んでいて、push 済みの commit と PR がある状態。 */
  const implemented = (pr: number | null) => {
    writeFileSync(join(env.repo.work, "done.txt"), "implemented\n");
    git(env.repo.work, "add", "done.txt");
    git(env.repo.work, "commit", "-qm", "implemented");
    git(env.repo.work, "push", "-q", "origin", "HEAD");
    if (pr !== null) env.world.openPr(pr);
  };

  test(
    "既存の PR に対して、実装を飛ばして CI 待ち → レビュー → 要約を行う",
    async () => {
      setup();
      implemented(56);
      env.world.scripts({
        claude: { implement: ["commit"], fix: [], summarize: ["result"] },
        agy: { review: ["say:指摘なし"] },
      });
      env.world.checks([["pass"]]);
      const r = await main(["--from", "review"]);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(status()).toBe("done");
      expect(read("run.log")).toContain("PR #56");
      expect(env.world.ghLog()).toContain("pr checks 56 --json bucket");
      expect(env.world.calls().map((c) => `${c.name}:${c.kind}`)).toEqual([
        "agy:review",
        "claude:fix",
        "claude:summarize",
      ]);
    },
    TIMEOUT,
  );

  test(
    "PR が無ければ、誰も呼ばずに failed で終わる",
    async () => {
      setup();
      implemented(null);
      env.world.scripts({ claude: { implement: ["commit"] }, agy: { review: ["say:指摘なし"] } });
      const r = await main(["--from", "review"]);
      expect(r.code).toBe(1);
      expect(status()).toBe("failed: PR が無い");
      expect(env.world.calls()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "--local と併せると、PR を使わずにローカルの commit をレビューする",
    async () => {
      setup();
      implemented(null);
      env.world.scripts({
        claude: { implement: ["commit"], fix: [], summarize: ["result"] },
        agy: { review: ["say:指摘なし"] },
      });
      const r = await main(["--from", "review", "--local"]);
      expect(r.code).toBe(0);
      expect(status()).toBe("done");
      expect(env.world.calls().map((c) => `${c.name}:${c.kind}`)).toEqual([
        "agy:review",
        "claude:fix",
        "claude:summarize",
      ]);
      expect(env.world.ghLog()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "知らない値では起動しない",
    async () => {
      setup();
      const r = await main(["--from", "fix"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--from");
      expect(env.world.calls()).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("models.yaml", () => {
  const MODELS = `
claude:
  high: [c1@high, c2@high]
  light: [c-small@low]
agy:
  high: [a1, a2]
`;
  const writeModels = (text = MODELS) => writeFileSync(join(env.home, "models.yaml"), text);
  const invocations = (kind: string) =>
    env.world
      .calls()
      .filter((c) => c.kind === kind)
      .map((c) => `${c.name} ${c.args.join(" ")}`);

  test(
    "作業ごとの段階の並びでモデルと effort を渡し、利用上限のモデルは次へ切り替える",
    async () => {
      setup();
      writeModels();
      env.world.scripts({
        claude: { implement: ["commit"], fix: [], summarize: ["result"] },
        agy: { review: ["fail-if-model:a1", "say:指摘なし"] },
      });
      const r = await main(["--local"]);
      expect(r.code).toBe(0);
      expect(status()).toBe("done");
      expect(invocations("implement")).toEqual([
        expect.stringMatching(
          /^claude --model c1 --session-id [0-9a-f-]{36} --effort high --dangerously-skip-permissions -p$/,
        ),
      ]);
      expect(invocations("review")).toEqual([
        "agy --model a1 --dangerously-skip-permissions -p",
        "agy --model a2 --dangerously-skip-permissions -p",
      ]);
      expect(invocations("summarize")).toEqual([
        "claude --model c-small --effort low --dangerously-skip-permissions -p",
      ]);
      expect(read("review-1-agy.md")).toContain("指摘なし\n");
      expect(read("run.log")).toContain("agy:a1 が失敗した。agy:a2 で試し直す");
    },
    TIMEOUT,
  );

  test(
    "実装担当が何も変えずに落ちたら次のモデルで実装し、書き換えてから落ちたら切り替えない",
    async () => {
      setup();
      writeModels();
      env.world.scripts({
        claude: { implement: ["fail-if-model:c1", "commit"], fix: [], summarize: ["result"] },
        agy: { review: ["say:指摘なし"] },
      });
      expect((await main(["--local"])).code).toBe(0);
      expect(invocations("implement").map((l) => l.split(" ")[2])).toEqual(["c1", "c2"]);
      env.repo.cleanup();

      setup();
      writeModels();
      env.world.scripts({
        claude: { implement: ["commit", "fail-if-model:c1"] },
        agy: { review: ["say:指摘なし"] },
      });
      expect((await main(["--local"])).code).toBe(1);
      expect(status()).toBe("failed: 実装担当が異常終了した");
      expect(invocations("implement").map((l) => l.split(" ")[2])).toEqual(["c1"]);
    },
    TIMEOUT,
  );

  test(
    "書き間違えた models.yaml では起動しない",
    async () => {
      setup();
      writeModels("claude:\n  hgih: [c1]\n");
      const r = await main(["--local"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("知らない段階: hgih");
      expect(env.world.calls()).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "models は並びを表示し、--file で検査できる（worktree の外でも動く）",
    async () => {
      setup();
      writeModels();
      const shown = await main(["models"]);
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain("a1 → a2");

      const opts = { cwd: env.home, world: env.world, home: env.home };
      const bad = join(env.home, "bad.yaml");
      writeFileSync(bad, "copilot:\n  high: [x]\n");
      const checked = await runMain(["models", "--file", bad], opts);
      expect(checked.code).toBe(2);
      expect(checked.stderr).toContain("知らないエージェント: copilot");
      const missing = await runMain(["models", "--file", join(env.home, "none.yaml")], opts);
      expect(missing.code).toBe(2);
    },
    TIMEOUT,
  );
});

describe("リポジトリゲートの E2E", () => {
  test.each(["implement", "gate"])(
    "基点にあるゲートを --from %s で実行する",
    async (from) => {
      setup();
      // 基点にゲートファイルを置く
      const agentsDir = join(env.repo.work, ".agents");
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(join(agentsDir, "autopilot-gate.md"), "# E2E ゲート手順書\n");
      git(env.repo.work, "add", ".agents");
      git(env.repo.work, "commit", "-qm", "add gate");
      git(env.repo.work, "push", "-q", "origin", "HEAD:main");

      // 作業ブランチを切る
      git(env.repo.work, "checkout", "-b", "feat/test-gate");

      env.world.scripts({
        claude: {
          implement: ["commit"],
          summarize: ["result"],
        },
        agy: {
          review: ["say:判定: must なし\n確かめたこと: 差分"],
          gate: ["say:判定: 合格\nゲート確認OK"],
        },
      });

      const r = await main(["--local", "--from", from]);
      expect(r.code).toBe(0);
      expect(status()).toBe("done");

      const calls = env.world.calls().map((c) => `${c.name}:${c.kind}`);
      expect(calls).toContain("agy:gate");
      if (from === "gate") expect(calls).toEqual(["agy:gate", "claude:summarize"]);
      expect(read("gate-src-default.md")).toBe("# E2E ゲート手順書\n");
      expect(read("gate-1-default.md")).toContain("判定: 合格");
      expect(read("gate-1-default.md")).toContain("担当: agy");
      expect(read("run.log")).toContain("ゲート (default): pass 担当: agy");
      expect(read("result.md")).toBe("要約\n");
    },
    TIMEOUT,
  );
});

describe("仕様検討の E2E (--from spec)", () => {
  test(
    "仕様検討（退避・検討・仕様レビュー・確定）を経て実装・レビュー・要約まで完走する",
    async () => {
      setup();
      // 前回の spec.md を配置して退避を検証する
      writeFileSync(join(env.dir, "spec.md"), "# 前回の仕様\n");

      env.world.scripts({
        claude: {
          spec: ["spec"],
          implement: ["commit"],
          fix: [],
          summarize: ["result"],
        },
        agy: {
          specReview: ["say:判定: must なし\n問題なし"],
          review: ["say:判定: must なし\n確かめたこと: 差分"],
        },
      });

      const r = await main(["--local", "--from", "spec"]);
      expect(r.code).toBe(0);
      expect(status()).toBe("done");

      // spec.md が spec-prev.md に退避され、新しい spec.md が作成されている
      expect(read("spec-prev.md")).toBe("# 前回の仕様\n");
      expect(read("spec.md")).toContain("# 仕様\n実装する");

      // 呼び出し順序の検証: spec → specReview → implement → review → fix → summarize
      const calls = env.world.calls().map((c) => `${c.name}:${c.kind}`);
      expect(calls).toEqual([
        "claude:spec",
        "agy:specReview",
        "claude:implement",
        "agy:review",
        "claude:fix",
        "claude:summarize",
      ]);
      expect(read("run.log")).toContain("仕様を確定した");
      expect(read("result.md")).toBe("要約\n");
    },
    TIMEOUT,
  );

  test(
    "仕様検討で仕様レビューが全員失敗した場合、PR なしで要約を作成して終了する",
    async () => {
      setup();
      env.world.scripts({
        claude: {
          spec: ["spec"],
          summarize: ["result"],
        },
        agy: {
          specReview: ["fail"],
        },
      });

      const r = await main(["--local", "--from", "spec"]);
      expect(r.code).toBe(0);
      expect(status()).toContain("needs-human: 仕様レビュー担当が全員失敗した");

      // 実装担当は起動されず、PR も作られず、要約担当のみが起動される
      const calls = env.world.calls().map((c) => `${c.name}:${c.kind}`);
      expect(calls).toEqual(["claude:spec", "agy:specReview", "claude:summarize"]);
      expect(read("result.md")).toBe("要約\n");

      // 要約担当に未確定の spec.md が渡っていること
      const sumCall = env.world.calls().find((c) => c.kind === "summarize")!;
      expect(sumCall.prompt).toContain(".autopilot/spec.md");
    },
    TIMEOUT,
  );
});

describe("バッククォートを含む要約投稿と前回実行結果の分離", () => {
  test(
    "1回目の review-2-claude.md 等が 2回目の開始時に history/ へ退避され、2回目の .autopilot/ 直下に混在しない",
    async () => {
      setup();
      // 1回目の実行で残ったファイルを再現する
      writeFileSync(join(env.dir, "review-1-claude.md"), "1回目レビュー1\n");
      writeFileSync(join(env.dir, "review-2-claude.md"), "1回目レビュー2\n");
      writeFileSync(join(env.dir, "spec-review-1-claude.md"), "1回目仕様レビュー\n");
      writeFileSync(join(env.dir, "gate-1-e2e.md"), "1回目ゲート\n");
      writeFileSync(join(env.dir, "ci-fail-1.log"), "1回目CI失敗\n");
      writeFileSync(join(env.dir, "inbox-1.md"), "1回目追加指示\n");
      writeFileSync(join(env.dir, "agent-stdout.log"), "1回目標準出力\n");
      writeFileSync(join(env.dir, "agent-review-2-claude.md.log"), "1回目エージェントログ\n");
      writeFileSync(join(env.dir, "decisions.md"), "継続する判断\n");

      env.world.scripts({
        claude: { implement: ["commit"], fix: [], summarize: ["result"] },
        agy: { review: ["say:判定: must なし\n確かめたこと: 差分"] },
      });

      const r = await main(["--local"]);
      expect(r.code).toBe(0);
      expect(status()).toBe("done");

      // 2回目の .autopilot/ 直下には前回の review-2-claude.md 等が残っていない
      for (const oldFile of [
        "review-1-claude.md",
        "review-2-claude.md",
        "spec-review-1-claude.md",
        "gate-1-e2e.md",
        "ci-fail-1.log",
        "inbox-1.md",
        "agent-review-2-claude.md.log",
      ]) {
        expect(existsSync(join(env.dir, oldFile))).toBe(false);
      }
      // agent-stdout.log は 2回目で新しく作られるため、前回の内容は残っていない
      expect(read("agent-stdout.log")).not.toContain("1回目標準出力");
      // 2回目のレビュー結果は直下にある
      expect(read("review-1-agy.md")).toContain("判定: must なし");
      expect(read("decisions.md")).toBe("継続する判断\n");

      // 前回ファイルは history/<dir>/ に退避されている
      const historyDirs = readdirSync(join(env.dir, "history"));
      expect(historyDirs).toHaveLength(1);
      const archivedDir = join(env.dir, "history", historyDirs[0]!);
      expect(readFileSync(join(archivedDir, "review-2-claude.md"), "utf8")).toBe(
        "1回目レビュー2\n",
      );
      expect(readFileSync(join(archivedDir, "agent-stdout.log"), "utf8")).toBe("1回目標準出力\n");
      expect(read("run.log")).toContain(
        `前回の実行結果を .autopilot/history/${historyDirs[0]} へ退避した (8 件)`,
      );
    },
    TIMEOUT,
  );

  test(
    // 本物のエージェント CLI は呼ばない規約のため、プロンプトの指示自体は prompts.test.ts / regressions.test.ts で検証し、
    // ここではファイル出力と gh pr comment --body-file の経路でバッククォートやシェル構文が欠落・展開されないことを確かめる。
    "偽エージェントがファイル書き込みと gh pr comment --body-file で要約を投稿したとき、バッククォートやシェル構文を含む result.md がそのまま 1 回分記録される",
    async () => {
      setup();
      const summaryBody = [
        "## 要約",
        "- `hidden` フラグとコミット `abc1234` を確認した。",
        "- 検証で `./scripts/check.sh` を実行し、$(echo INJECTED) や $HOME も文字列として記載した。",
        "- シングルクォート 'EOF' とダブルクォート \"quoted\" を含む。",
      ].join("\n");

      env.world.scripts({
        claude: {
          implement: ["commit", "push", "pr"],
          fix: [],
          summarize: [`result:${summaryBody}`, "comment"],
        },
        agy: {
          review: ["say:判定: must なし\n確かめたこと: 差分"],
        },
      });
      env.world.checks([["pass"]]);

      const r = await main([]);
      expect(r.code).toBe(0);
      expect(status()).toBe("done");

      expect(read("result.md")).toBe(summaryBody);
      const comments = env.world.comments();
      expect(comments).toHaveLength(1);
      expect(comments[0]?.args).toEqual(["pr", "comment", "--body-file", ".autopilot/result.md"]);
      expect(comments[0]?.body).toBe(summaryBody);
      expect(comments[0]?.body).toContain("`hidden`");
      expect(comments[0]?.body).toContain("`./scripts/check.sh`");
      expect(comments[0]?.body).toContain("$(echo INJECTED)");
      expect(read("run.log")).not.toContain("result.md が異常に長い");
    },
    TIMEOUT,
  );
});
