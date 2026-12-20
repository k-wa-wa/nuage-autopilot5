import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { State } from "./state.ts";
import { tempDir } from "./testing/helpers.ts";

describe("State", () => {
  let dir: ReturnType<typeof tempDir>;
  afterEach(() => dir.cleanup());

  test("stage は status を置き換え、run.log に追記する", () => {
    dir = tempDir();
    const s = new State(dir.path);
    s.stage("implementing");
    s.stage("done");
    expect(s.status()).toBe("done");
    expect(s.read("run.log")).toMatch(/== implementing\n.*== done\n$/);
  });

  test("status が無ければ - を返す", () => {
    dir = tempDir();
    expect(new State(dir.path).status()).toBe("-");
  });

  test("追加指示はラウンドごとの名前に退避し、二度読ませない", () => {
    dir = tempDir();
    const s = new State(dir.path);
    expect(s.takeInbox(1)).toBeNull();
    writeFileSync(s.file("inbox.md"), "テストも足して\n");
    expect(s.takeInbox(1)).toBe("inbox-1.md");
    expect(s.read("inbox-1.md")).toBe("テストも足して\n");
    expect(existsSync(s.file("inbox.md"))).toBe(false);
    expect(s.takeInbox(2)).toBeNull();
  });

  test("空の inbox.md は追加指示として扱わない", () => {
    dir = tempDir();
    const s = new State(dir.path);
    writeFileSync(s.file("inbox.md"), "");
    expect(s.takeInbox(1)).toBeNull();
  });

  test("run.pid のプロセスが生きているときだけ実行中とみなす", () => {
    dir = tempDir();
    const s = new State(dir.path);
    expect(s.runningPid()).toBeNull();
    writeFileSync(s.file("run.pid"), String(process.pid));
    expect(s.runningPid()).toBe(process.pid);
    // 落ちたプロセスの残骸
    writeFileSync(s.file("run.pid"), "9999999");
    expect(s.runningPid()).toBeNull();
    writeFileSync(s.file("run.pid"), "garbage");
    expect(s.runningPid()).toBeNull();
  });

  test("rel は worktree からの相対パス（プロンプトに書く用）", () => {
    dir = tempDir();
    expect(new State(dir.path).rel("request.md")).toBe(".autopilot/request.md");
  });

  test("archivePreviousRun は退避対象だけ無ければ空ディレクトリを作らず null を返す", () => {
    dir = tempDir();
    const s = new State(dir.path);
    for (const keep of [
      "request.md",
      "spec.md",
      "spec-prev.md",
      "decisions.md",
      "inbox.md",
      "run.log",
      "status",
      "run.pid",
    ]) {
      writeFileSync(s.file(keep), `${keep}\n`);
    }
    expect(s.archivePreviousRun()).toBeNull();
    expect(existsSync(s.file("history"))).toBe(false);
  });

  test("archivePreviousRun は退避対象ファイルのみを .autopilot/history/<timestamp>/ へ移動し、保持対象は残す", () => {
    dir = tempDir();
    const s = new State(dir.path);
    const archivedTargets = [
      "result.md",
      "needs-human.md",
      "pr-body.md",
      "commit-msg.txt",
      "review-1-claude.md",
      "review-2-agy.md",
      "spec-review-1-claude.md",
      "gate-src-e2e.md",
      "gate-1-e2e.md",
      "ci-fail-1.log",
      "inbox-1.md",
      "agent-stdout.log",
      "agent-review-1-claude.md.log",
    ];
    const keptFiles = [
      "request.md",
      "spec.md",
      "spec-prev.md",
      "decisions.md",
      "inbox.md",
      "run.log",
      "status",
      "run.pid",
    ];
    for (const f of [...archivedTargets, ...keptFiles]) {
      writeFileSync(s.file(f), `content:${f}\n`);
    }
    // パターンに似た名前のディレクトリは退避しない
    mkdirSync(s.file("review-dir.md"));

    const dest = s.archivePreviousRun(new Date(2026, 11, 21, 5, 6, 7, 89));
    expect(dest).toBe("history/20261221-050607-089");

    for (const f of archivedTargets) {
      expect(existsSync(s.file(f))).toBe(false);
      expect(readFileSync(join(s.file(dest!), f), "utf8")).toBe(`content:${f}\n`);
    }
    for (const f of keptFiles) {
      expect(existsSync(s.file(f))).toBe(true);
    }
    expect(existsSync(s.file("review-dir.md"))).toBe(true);
    expect(s.read("run.log")).toContain(
      `前回の実行結果を .autopilot/${dest} へ退避した (${archivedTargets.length} 件)`,
    );
  });

  test("archivePreviousRun は同一タイムスタンプでも連番を付けて衝突しない", () => {
    dir = tempDir();
    const s = new State(dir.path);
    const sameTime = new Date(2026, 11, 21, 5, 6, 7, 89);

    writeFileSync(s.file("result.md"), "1回目\n");
    const d1 = s.archivePreviousRun(sameTime);
    writeFileSync(s.file("result.md"), "2回目\n");
    const d2 = s.archivePreviousRun(sameTime);
    writeFileSync(s.file("result.md"), "3回目\n");
    const d3 = s.archivePreviousRun(sameTime);

    expect([d1, d2, d3]).toEqual([
      "history/20261221-050607-089",
      "history/20261221-050607-089-2",
      "history/20261221-050607-089-3",
    ]);
    expect(readFileSync(join(s.file(d1!), "result.md"), "utf8")).toBe("1回目\n");
    expect(readFileSync(join(s.file(d2!), "result.md"), "utf8")).toBe("2回目\n");
    expect(readFileSync(join(s.file(d3!), "result.md"), "utf8")).toBe("3回目\n");
  });
});
