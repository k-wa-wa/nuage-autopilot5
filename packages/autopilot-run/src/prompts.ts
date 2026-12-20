/**
 * 裏の担当に渡すプロンプト。判断はすべてここで LLM に委ねる。
 * 担当は窓口との会話を知らないので、必要な情報は .autopilot/ のファイルで渡す。
 */

const AUTONOMOUS_RULES = `人間は不在なので質問しない。
禁止: PR のマージ、Issue・PR のクローズ、既定ブランチへの push、.autopilot/ のコミット、機密情報（APIキー・秘密鍵・未暗号化 SOPS 等）のコミットや Issue・PR への投稿。`;

const FILE_EDIT_RULES = `ファイルへの書き込みや長い文章（PR 本文・コミットメッセージ等）の作成にはファイル編集の機能を使い、シェル（ヒアドキュメント・echo・printf・python -c 等）で本文を渡さない。
コマンドへ長文を渡すときも、ファイル編集の機能で .autopilot/ 配下に書いた一時ファイル（例: .autopilot/pr-body.md・.autopilot/commit-msg.txt）を --body-file や -F 等で渡す。`;

const RULES = `あなたは自律実行の担当である。${AUTONOMOUS_RULES}
迷ったら妥当な方を選び、判断と理由を .autopilot/decisions.md に追記する。
${FILE_EDIT_RULES}`;

export type ShipMode = "pr" | "local";

function ship(mode: ShipMode): string {
  return mode === "pr"
    ? "変更を commit して作業ブランチを push する。PR が無ければ gh pr create --body-file で作る（本文はファイル編集の機能で書き、request の要点と関連 Issue があれば Closes #番号 を含める）。Draft にはしない。"
    : "変更は commit まで行う。push と PR 作成はしない。";
}

export function implement(mode: ShipMode, specPath: string): string {
  return `${RULES}

${specPath} の仕様を実装し、テストがあれば実行して通す。${ship(mode)}`;
}

export interface SpecInput {
  requestPath: string;
  specPath: string;
  prevSpecPath?: string | null;
}

export function spec(input: SpecInput): string {
  const prev = input.prevSpecPath
    ? `\n前回の仕様案 ${input.prevSpecPath} があれば下書きとして参考にしてよい。`
    : "";
  return `あなたは仕様検討の担当である。コードは一切変更しない。
${AUTONOMOUS_RULES}
迷ったら妥当な方を選び、判断と理由を .autopilot/decisions.md に追記する。
${FILE_EDIT_RULES}

${input.requestPath} とコードを読み、${input.specPath} を書く。
内容: 目的 / 仕様 / 受け入れ条件 / 設計判断とその理由。
${input.requestPath} の「合意した仕様」は変えない。
人間に聞くことがあれば .autopilot/needs-human.md に書く（選択肢と推奨を添える）。${prev}`;
}

export interface SpecReviewInput {
  specPath: string;
  requestPath: string;
}

export function specReview(input: SpecReviewInput): string {
  return `あなたは仕様レビュアーである。ファイルは一切変更しない。
${input.specPath} を ${input.requestPath} とコードに照らして見る。
.autopilot/decisions.md があれば読む。そこで理由を付けて見送った指摘は、その理由が誤っている根拠を示せない限り繰り返さない。

次の観点を点検する。
- 依頼とのずれ: ${input.requestPath} の依頼や合意内容とずれていないか
- 受け入れ条件: 確かめられる受け入れ条件になっているか
- 設計の約束との衝突: リポジトリのルールや設計指針と衝突していないか
- 頼まれていない変更: 依頼にない不要な変更や過剰な仕様が含まれていないか

重要度は次のとおり付ける。
- must: 依頼を満たさない・矛盾や欠陥がある・設計の約束に反する。直さずに進められないもの
- should: 直した方がよいが、直さなくても進められるもの
- nit: 好みや体裁・より良い書き方の提案

出力する前に上の全観点で指摘（must / should / nit）を洗い出す。
1 行目は「${VERDICT.must}」か「${VERDICT.none}」の文字列だけを書き、ほかの語は足さない。
2 行目以降に、指摘を重要度付きの箇条書きで書く（「${VERDICT.none}」は must が 0 件という意味であり、should や nit があれば「指摘なし」とせず続けてすべて書く）。`;
}

export interface SpecFixInput {
  specPath: string;
  requestPath: string;
  reviews: string[];
}

export function specFix(input: SpecFixInput): string {
  return `${AUTONOMOUS_RULES}
${FILE_EDIT_RULES}

あなたは仕様検討の担当である。コードは一切変更しない。
仕様レビュー結果を読み、${input.specPath} の must と should を直す。nit は直さなくてよい。
仕様レビュー結果: ${input.reviews.join(", ")}
${input.requestPath} の「合意した仕様」は変えない。
must を見送るときは、理由を .autopilot/decisions.md に書く。
人間に聞くことがあれば .autopilot/needs-human.md に書く（選択肢と推奨を添える）。`;
}

/** レビューの 1 行目。修正ループはこれを読んで、再レビューが要るかを決める。 */
export const VERDICT = { must: "判定: must あり", none: "判定: must なし" } as const;

export interface ReviewInput {
  baseSha: string;
  /** 前回のレビューの時点の HEAD。2 周目以降だけ渡す。 */
  since: string | null;
  specPath: string;
}

const COMMON_REVIEW_RULES = `重要度は次のとおり付ける。軽微な懸念や好み・改善点であっても、遠慮せず should や nit として積極的に挙げる（1 周目は should を直し、nit は要約で人間に渡すため）。
- must: 仕様を満たさない・バグ・データや本番を壊す。直さずに出せないもの
- should: 直した方がよいが、直さなくても仕様どおり動くもの
- nit: 好みや体裁・より良い書き方の提案

出力する前に上の全観点で指摘（must / should / nit）を洗い出す。
1 行目は「${VERDICT.must}」か「${VERDICT.none}」の文字列だけを書き、ほかの語は足さない。
2 行目以降に、指摘を重要度付きの箇条書きで書く（「${VERDICT.none}」は must が 0 件という意味であり、should や nit があれば「指摘なし」とせず続けてすべて書く）。
指摘の有無にかかわらず、最後に「確かめたこと:」として、各観点・仕様の各項目・テスト・影響範囲のどれをどう確かめたかを 2〜3 行で書く。`;

export function review(input: ReviewInput): string {
  const since = input.since
    ? `\n前回のレビューの後の修正は \`git diff ${input.since}..HEAD\` である。ここを中心に、直っていないものと、修正で新たに壊れたものを見る。`
    : "";
  return `あなたはコードレビュアーである。ファイルは一切変更しない。
\`git diff ${input.baseSha}...HEAD\` の変更と周辺コードを読み、${input.specPath} の仕様に照らすだけでなく、差分を疑って読み、壊れるシナリオや盲点を積極的に探す。${since}
.autopilot/decisions.md があれば読む。そこで理由を付けて見送った指摘は、その理由が誤っている根拠を示せない限り繰り返さない。

次の観点をすべて点検する。
- 仕様の充足: 解釈違い・見落とし・過剰な変更（頼まれていない変更）がないか
- エッジケース・境界値・異常系: null・空値・タイムアウト・リソースリーク・エラー処理の漏れがないか
- セキュリティ・権限・秘密情報: 権限の緩めすぎ・秘密情報の扱い・未検証の入力がないか
- リポジトリのルール: AGENTS.md・設計指針・文体などの遵守
- 既存機能への副作用・退行（Regression）: 既存の振る舞いや呼び出し元を壊していないか
- テストの妥当性と十分性: 正常系のみのテストになっていないか、不十分なモックで欠陥を隠していないか

${COMMON_REVIEW_RULES}`;
}

/**
 * レビュー・ゲートの出力から、最初に現れる「判定:」で始まる行を返す。
 * Markdown の装飾と空白を除いて比べる。前置きの行があっても判定を読めるようにする。
 * 引用（> で始まる行）は前回の結果などの引き写しかもしれないので、引用でない判定の行を先に読む。
 * 引用の判定しか無いときだけ、それを読む。
 */
function verdictLine(text: string): string | undefined {
  const verdicts = text
    .split("\n")
    .map((l) => ({
      quoted: l.trimStart().startsWith(">"),
      line: l.replace(/[*#`>_\s]/g, ""),
    }))
    .filter((v) => v.line.startsWith("判定:"));
  return (verdicts.find((v) => !v.quoted) ?? verdicts[0])?.line;
}

/**
 * レビューに must があるか。最初の「判定:」の行を読む。
 * 判定が読めなければ、見落としより再レビューの方が安いので must ありとみなす。
 */
export function reviewHasMust(text: string): boolean {
  return verdictLine(text) !== VERDICT.none.replace(/\s/g, "");
}

/** ゲートの 1 行目。pipeline はこれを読んで合否・対象外・判定不能を決める。 */
export const GATE_VERDICT = {
  pass: "判定: 合格",
  fail: "判定: 不合格",
  skip: "判定: 対象外",
  inconclusive: "判定: 判定不能",
} as const;

export type GateVerdict = "pass" | "fail" | "skip" | "inconclusive" | "unknown";

/**
 * ゲートの判定を読む。最初の「判定:」の行を読む。
 * 判定が読めなければ unknown を返す。
 */
export function parseGateVerdict(text: string): GateVerdict {
  const line = verdictLine(text);
  if (!line) return "unknown";
  if (line === GATE_VERDICT.pass.replace(/\s/g, "")) return "pass";
  if (line === GATE_VERDICT.fail.replace(/\s/g, "")) return "fail";
  if (line === GATE_VERDICT.skip.replace(/\s/g, "")) return "skip";
  if (line === GATE_VERDICT.inconclusive.replace(/\s/g, "")) return "inconclusive";
  return "unknown";
}

export interface GateInput {
  name: string;
  sourcePath: string;
  baseSha: string;
  pr: number | null;
}

export function gate(input: GateInput): string {
  const prInfo = input.pr
    ? `PR 番号は #${input.pr} である。`
    : "PR 番号はない（--local で実行中）。Preview 環境が必要なゲートは「対象外」と判定する。";

  return `あなたはリポジトリのゲート検証担当である。ファイルは一切変更しない。
${AUTONOMOUS_RULES}
ゲートの手順書 ${input.sourcePath} を読み、書かれた手順を実際に実行して確かめる。
これは基点から取り出した手順書である。作業ツリーの .agents/autopilot-gate*.md は読まない。
${prInfo}
基点のコミットは ${input.baseSha} である。変更内容は \`git diff ${input.baseSha}...HEAD\` で確認できる。

ゲートの手順書の「守ること」（読み取り専用など）を最優先にする。
手順の実行で自分が作ったファイル（テストの出力・ビルド成果物・ログなど）だけを、終える前に消す。ほかのゲートが同時に動いているので、git clean・git stash・git checkout など作業ツリー全体を戻すコマンドは使わない。未 commit のファイルが残っていると、autopilot は人間に返す。
外部システムの一時的なエラー・環境が立ち上がらない等で確かめられなかったときは、不合格ではなく判定不能と書く。

1 行目は次のどれか 1 つだけを書く:
- ${GATE_VERDICT.pass} — 確かめて問題なし
- ${GATE_VERDICT.fail} — 確かめて、この変更に問題がある
- ${GATE_VERDICT.skip} — 手順書の対象外の条件に当たる、または --local で必要な Preview が無い
- ${GATE_VERDICT.inconclusive} — 外部要因でコードの良否を判定できない
判定の行には説明やほかの語を足さない。

2 行目以降に、実行したこと・結果・不合格や判定不能の根拠（どのコマンドがどう失敗したか）を書く。`;
}

/** 修正で直す範囲。1 周目は should まで直し、2 周目以降は must だけにして指摘の連鎖を止める。 */
export type FixScope = "must-should" | "must";

export interface FixInput {
  mode: ShipMode;
  scope: FixScope;
  reviews: string[];
  ciLog: string | null;
  inbox: string | null;
  gateLogs?: string[];
  specPath: string;
}

export function fix(input: FixInput): string {
  const items = [
    input.inbox && `人間からの追加指示: ${input.inbox}（最優先）`,
    input.ciLog && `CI の失敗ログ: ${input.ciLog}`,
    input.gateLogs &&
      input.gateLogs.length > 0 &&
      `ゲートの不合格結果: ${input.gateLogs.join(", ")}`,
    input.reviews.length > 0 && `レビュー結果: ${input.reviews.join(", ")}`,
  ].filter(Boolean);
  const scope =
    input.scope === "must-should"
      ? "レビューの must と should を直す。nit は直さない。"
      : "レビューの must だけを直す。should と nit は直さない。";
  return `${RULES}

${input.specPath} の仕様を読み、仕様に照らして直す（実装の会話の続きでないときも、仕様を知ったうえで判断するため）。
次のファイルを読み、直すべきものを直す。
${items.map((i) => `- ${i}`).join("\n")}

受け取った指摘・失敗ログ・不合格結果を読み、コードを直すか、人間に返すかを自分で判断する（例: 外部システムの一時的なエラー、環境・認証・権限の問題、仕様の解釈で人間の判断が要るものなど、コードで片付かないものは人間に返す）。
失敗を隠す修正はしない（テストの削除・skip、リトライで覆う、期待値やゲートの基準を緩める等）。

${scope}直さない指摘は要約で人間に渡すので、ここで手を入れなくてよい。
must を見送るときは、理由を .autopilot/decisions.md に書く。
直せるものは直してテストを通して ${ship(input.mode)}
そのうえで人間に返すものがあれば、理由を .autopilot/needs-human.md に書く。
直すものが無ければ何も変更しない。変更しないことは失敗ではない。`;
}

/**
 * 要約のプロンプト。outcome は autopilot が決めた終わり方（status に書くもの）。
 * 理由が run.log にしか無い needs-human（CI が終わらない・上限に達した・未 commit のファイルなど）も要約に渡す。
 */
export function summarize(
  baseSha: string,
  pr: number | null,
  outcome: string,
  specPath: string,
): string {
  const verifyStep =
    pr !== null
      ? "\n投稿の前に .autopilot/result.md を読み直し、語の欠けや意図しないコマンド出力の混入が無いことを確かめる。"
      : "\n完了の前に .autopilot/result.md を読み直し、語の欠けや意図しないコマンド出力の混入が無いことを確かめる。";
  const commentStep =
    pr !== null
      ? `\nPR #${pr} に gh pr comment --body-file .autopilot/result.md により要約内容をコメントとして投稿する。投稿は 1 回だけにする。投稿後に修正するときは新しく投稿せず、gh pr comment ${pr} --edit-last --body-file .autopilot/result.md で投稿済みのコメントを編集する。`
      : "";
  return `${RULES}

${specPath}・decisions.md・review-*.md・gate-*.md・spec-review-*.md・needs-human.md（存在する場合）と \`git log ${baseSha}..HEAD\` を元に、人間向けの要約を .autopilot/result.md に書く。
.autopilot/result.md はファイル編集の機能で書き、シェル（ヒアドキュメント・echo・printf・python -c 等）で本文を渡さない。
今回の結果は「${outcome}」である（autopilot が決めた。needs-human ならその理由を「人間の判断が必要なこと」に必ず書き、選択肢と推奨を添える）。
内容: 仕様の要点 / 何をしたか / 主な判断とその理由 / 見送った指摘 / 人間の判断が必要なこと。needs-human.md の理由や、ゲートの判定不能・実行失敗なども確認し、判断が必要なことが無ければ「なし」と書く。短く。
仕様の要点として、依頼および ${specPath} から何を実現したか（仕様未確定の場合はその旨と仕様案の要点）を書く。
レビュー結果について、仕様レビューとコードレビューそれぞれの担当（CLI・モデル）、判定（must あり / なし）、must / should の件数、主な指摘を書く。
gate-src-*.md は手順書なので結果と混同しない。.autopilot/history/ 配下は過去の実行分であるため要約の対象に含めない。run.log には過去の実行分も残るため、最後の \`start impl=\` の行より後だけを今回の実行の結果として扱う。今回行っていないレビューやゲートは「なし」と書く。
ゲート結果について、ゲートごとの判定と担当（CLI・モデル）を書く（対象外・判定不能もその旨を書く）。${verifyStep}${commentStep}`;
}
