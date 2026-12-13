{
  pkgs,
  system,
  nixpkgs,
  autopilotPackage,
}:
let
  testHome = "/var/empty/autopilot5-test-home";
  evalFor =
    agents:
    nixpkgs.lib.nixosSystem {
      inherit system;
      modules = [
        ./module.nix
        {
          system.stateVersion = "25.05";
          users.users.testuser = {
            isNormalUser = true;
            group = "users";
            home = testHome;
          };
          programs.autopilot5 = {
            enable = true;
            user = "testuser";
            package = autopilotPackage;
          }
          // pkgs.lib.optionalAttrs (agents != null) { inherit agents; };
        }
      ];
    };
  evalAll = evalFor null;
  evalClaude = evalFor [ "claude" ];
  actAll = evalAll.config.system.activationScripts.autopilot5Skills;
  actClaude = evalClaude.config.system.activationScripts.autopilot5Skills;
in
{
  autopilot5-skills-activation =
    pkgs.runCommand "autopilot5-skills-activation-check"
      {
        nativeBuildInputs = [
          pkgs.bash
          pkgs.coreutils
          pkgs.gnugrep
          pkgs.gnused
          pkgs.diffutils
        ];
        tmpfilesRules = builtins.concatStringsSep "\n" evalAll.config.systemd.tmpfiles.rules;
        claudeRules = builtins.concatStringsSep "\n" evalClaude.config.systemd.tmpfiles.rules;
        actAllText = actAll.text;
        actClaudeText = actClaude.text;
        activationDeps = builtins.concatStringsSep "," actAll.deps;
        srcSkillsDir = ../home/skills;
        passAsFile = [
          "tmpfilesRules"
          "claudeRules"
          "actAllText"
          "actClaudeText"
        ];
      }
      ''
        set -euo pipefail
        fail() { echo "ERROR: $*" >&2; exit 1; }

        [ "$activationDeps" = "users" ] || fail "deps expected 'users', got '$activationDeps'"
        ! grep -qE '^L\+ .*\.(claude|gemini/config|agents)/skills/' "$tmpfilesRulesPath" || fail "tmpfiles.rules にスキル用 L+ が残っている"
        for expected in \
          "d ${testHome}/.claude/skills 0700 testuser users -" \
          "d ${testHome}/.gemini/config/skills 0700 testuser users -" \
          "d ${testHome}/.agents/skills 0700 testuser users -" \
          "L+ ${testHome}/.claude/CLAUDE.md " \
          "L+ ${testHome}/.gemini/AGENTS.md " \
          "L+ ${testHome}/.codex/AGENTS.md " \
          "d ${testHome}/.local/bin 0755 testuser users -" \
          "L+ ${testHome}/.local/bin/gh "
        do
          grep -qF "$expected" "$tmpfilesRulesPath" || fail "tmpfiles.rules に期待するルールが無い: $expected"
        done
        ! grep -qE '\.(gemini|agents)' "$claudeRulesPath" || fail "claude のみ有効時に対象外ルールが出力された"

        work="$(mktemp -d)"
        trap 'rm -rf "$work"' EXIT
        mkdir -p "$work/bin" "$work/fail-mv-bin" "$work/home" "$work/home-claude" "$work/home-multi"
        chmod 0755 "$work/home" "$work/home-claude" "$work/home-multi"
        setpriv_log="$work/setpriv.log"
        cat > "$work/bin/setpriv" <<EOF
        #!${pkgs.bash}/bin/bash
        set -eu
        echo "\$*" >> "$setpriv_log"
        [ "\$1" = "--reuid=testuser" ] && [ "\$2" = "--regid=users" ] && [ "\$3" = "--init-groups" ] && [ "\$4" = "--" ] || { echo "unexpected setpriv args: \$*" >&2; exit 1; }
        shift 4
        exec "\$@"
        EOF
        real_mv="$(command -v mv)"
        cat > "$work/fail-mv-bin/mv" <<EOF
        #!${pkgs.bash}/bin/bash
        set -eu
        for a in "\$@"; do
          case "\$a" in */.autopilot5-tmp.*) exit 1 ;; esac
        done
        exec "$real_mv" "\$@"
        EOF
        chmod 0755 "$work/bin/setpriv" "$work/fail-mv-bin/mv"

        test_home="$work/home"
        sed "s|${testHome}|$test_home|g" "$actAllTextPath" > "$work/activate.sh"
        sed "s|${testHome}|$work/home-claude|g" "$actClaudeTextPath" > "$work/activate-claude.sh"

        run_activate() {
          local script="''${1:-$work/activate.sh}" extra_path="''${2:-}"
          : > "$setpriv_log"
          PATH="''${extra_path:+$extra_path:}$work/bin:$PATH" ${pkgs.bash}/bin/bash -c '
            _status=0
            trap "_status=1" ERR
            source "$1"
            trap -p ERR | grep -q "_status=1" || { echo "ERROR: ERR trap overwritten" >&2; exit 1; }
            exit "$_status"
          ' _ "$script"
        }

        assert_skill() {
          local home="$1" rel="$2" name="$3" src="$4"
          local d="$home/$rel/$name" f="$home/$rel/$name/SKILL.md"
          [ ! -L "$d" ] && [ -d "$d" ] || fail "$d が実体ディレクトリではない"
          [ ! -L "$f" ] && [ -f "$f" ] || fail "$f が実体ファイルではない"
          for p in "$(readlink -f "$d")" "$(readlink -f "$f")"; do
            case "$p" in /nix/store/*) fail "$d の realpath が /nix/store を指している: $p" ;; esac
          done
          cmp -s "$src" "$f" || fail "$f の内容が一致しない"
          [ "$(stat -c '%a' "$d")" = "700" ] && [ "$(stat -c '%a' "$f")" = "600" ] || fail "$d のモードが不正"
        }

        # 1. 初回実行
        run_activate
        [ "$(stat -c '%a' "$test_home")" = "755" ] || fail "ホームのモードが変更された"
        for d in .claude .claude/skills .gemini .gemini/config .gemini/config/skills .agents .agents/skills; do
          [ "$(stat -c '%a' "$test_home/$d")" = "700" ] || fail "$d のモードが 700 ではない"
        done
        for rel in .claude/skills .gemini/config/skills .agents/skills; do
          assert_skill "$test_home" "$rel" "autopilot" "$srcSkillsDir/autopilot/SKILL.md"
        done
        grep -qF -- "--reuid=testuser --regid=users --init-groups -- " "$setpriv_log" || fail "setpriv が呼ばれていない"

        # 2. 既存 symlink（有効・リンク切れ）・通常ファイルからの移行と管理外エントリ保護
        rm -rf "$test_home/.claude/skills/autopilot" "$test_home/.gemini/config/skills/autopilot" "$test_home/.agents/skills/autopilot"
        ln -s "$srcSkillsDir/autopilot/SKILL.md" "$test_home/.claude/skills/autopilot"
        ln -s "/nonexistent/broken-target" "$test_home/.gemini/config/skills/autopilot"
        echo "regular file" > "$test_home/.agents/skills/autopilot"
        mkdir -p "$test_home/.claude/skills/synced" "$test_home/.claude/skills/.trash" "$test_home/.gemini/config/skills/custom"
        echo "keep-synced" > "$test_home/.claude/skills/synced/keep.txt"
        echo "keep-trash" > "$test_home/.claude/skills/.trash/old.txt"
        echo "keep-custom" > "$test_home/.gemini/config/skills/custom/note.md"

        run_activate
        for rel in .claude/skills .gemini/config/skills .agents/skills; do
          assert_skill "$test_home" "$rel" "autopilot" "$srcSkillsDir/autopilot/SKILL.md"
        done
        [ "$(cat "$test_home/.claude/skills/synced/keep.txt")" = "keep-synced" ] || fail "synced が破壊された"
        [ "$(cat "$test_home/.claude/skills/.trash/old.txt")" = "keep-trash" ] || fail ".trash が破壊された"
        [ "$(cat "$test_home/.gemini/config/skills/custom/note.md")" = "keep-custom" ] || fail "custom が破壊された"

        # 3. 更新追従・不要ファイル削除・冪等再実行
        echo "stale" > "$test_home/.claude/skills/autopilot/SKILL.md"
        echo "obsolete" > "$test_home/.claude/skills/autopilot/obsolete.txt"
        mkdir -p "$test_home/.claude/skills/autopilot/old-sub"
        run_activate
        assert_skill "$test_home" ".claude/skills" "autopilot" "$srcSkillsDir/autopilot/SKILL.md"
        [ ! -e "$test_home/.claude/skills/autopilot/obsolete.txt" ] && [ ! -e "$test_home/.claude/skills/autopilot/old-sub" ] || fail "不要ファイルが残留"
        run_activate
        assert_skill "$test_home" ".claude/skills" "autopilot" "$srcSkillsDir/autopilot/SKILL.md"

        # 4. 差し替え失敗時の復元と一時ディレクトリ後始末
        echo "keep-on-rollback" > "$test_home/.claude/skills/autopilot/rollback.txt"
        ! run_activate "$work/activate.sh" "$work/fail-mv-bin" 2>/dev/null || fail "mv 失敗時にエラー終了しなかった"
        [ "$(cat "$test_home/.claude/skills/autopilot/rollback.txt")" = "keep-on-rollback" ] || fail "失敗時に旧ディレクトリが復元されなかった"
        for d in .claude/skills .gemini/config/skills .agents/skills; do
          for p in "$test_home/$d"/.autopilot5-*; do
            [ ! -e "$p" ] && [ ! -L "$p" ] || fail "一時ディレクトリが残留: $p"
          done
        done

        # 5. 複数スキル配置と cfg.agents 一部指定
        cp -R "$srcSkillsDir" "$work/multi-skills"
        chmod -R u+w "$work/multi-skills"
        mkdir -p "$work/multi-skills/second"
        echo "second skill" > "$work/multi-skills/second/SKILL.md"
        sed -E -e "s|${testHome}|$work/home-multi|g" \
            -e "s|$srcSkillsDir|$work/multi-skills|g" \
            -e "s|for s in ([^;]+);|for s in \1 second;|" \
            "$actAllTextPath" > "$work/activate-multi.sh"
        run_activate "$work/activate-multi.sh"
        for rel in .claude/skills .gemini/config/skills .agents/skills; do
          assert_skill "$work/home-multi" "$rel" "autopilot" "$work/multi-skills/autopilot/SKILL.md"
          assert_skill "$work/home-multi" "$rel" "second" "$work/multi-skills/second/SKILL.md"
        done

        run_activate "$work/activate-claude.sh"
        assert_skill "$work/home-claude" ".claude/skills" "autopilot" "$srcSkillsDir/autopilot/SKILL.md"
        [ ! -e "$work/home-claude/.gemini" ] && [ ! -e "$work/home-claude/.agents" ] || fail "対象外エージェントのディレクトリが作成された"

        # 6. symlink のスキル置き場・祖先ディレクトリ拒否
        protected="$work/protected"
        mkdir -p "$protected"
        chmod 0755 "$protected"
        rm -rf "$test_home/.claude/skills"
        ln -s "$protected" "$test_home/.claude/skills"
        ! run_activate 2>/dev/null || fail "symlink のスキル置き場を拒否しなかった"
        [ "$(stat -c '%a' "$protected")" = "755" ] && [ ! -e "$protected/autopilot" ] || fail "symlink 先が変更された"

        rm -rf "$test_home/.claude"
        ln -s "$protected" "$test_home/.claude"
        ! run_activate 2>/dev/null || fail "symlink の祖先ディレクトリを拒否しなかった"
        [ "$(stat -c '%a' "$protected")" = "755" ] || fail "祖先 symlink 先が変更された"

        touch "$out"
      '';
}
