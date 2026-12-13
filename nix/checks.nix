{
  pkgs,
  system,
  nixpkgs,
  autopilotPackage,
}:
let
  testHome = "/var/empty/autopilot5-test-home";
  evalSys = nixpkgs.lib.nixosSystem {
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
        };
      }
    ];
  };
  activationCfg = evalSys.config.system.activationScripts.autopilot5Skills;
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
        tmpfilesRules = builtins.concatStringsSep "\n" evalSys.config.systemd.tmpfiles.rules;
        activationScript = activationCfg.text;
        activationDeps = builtins.concatStringsSep "," activationCfg.deps;
        srcSkillFile = ../home/skills/autopilot/SKILL.md;
        passAsFile = [
          "tmpfilesRules"
          "activationScript"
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

        work="$(mktemp -d)"
        trap 'rm -rf "$work"' EXIT
        mkdir -p "$work/bin" "$work/home"
        chmod 0755 "$work/home"
        chown_log="$work/chown.log"
        cat > "$work/bin/chown" <<EOF
        #!${pkgs.bash}/bin/bash
        set -eu
        echo "\$*" >> "$chown_log"
        owner="" target=""
        for arg in "\$@"; do
          case "\$arg" in
            -h|-R|-hR|-Rh|--) ;;
            -*) echo "unexpected chown option: \$arg" >&2; exit 1 ;;
            *) if [ -z "\$owner" ]; then owner="\$arg"; else target="\$arg"; fi ;;
          esac
        done
        [ "\$owner" = "testuser:users" ] || { echo "unexpected chown owner: \$owner" >&2; exit 1; }
        [ -n "\$target" ] && [ -e "\$target" ] || { echo "chown target missing: \$target" >&2; exit 1; }
        EOF
        chmod 0755 "$work/bin/chown"

        test_home="$work/home"
        sed "s|${testHome}|$test_home|g" "$activationScriptPath" > "$work/activate.sh"

        run_activate() {
          : > "$chown_log"
          PATH="$work/bin:$PATH" ${pkgs.bash}/bin/bash -c '
            _status=0
            trap "_status=1" ERR
            source "$1"
            trap -p ERR | grep -q "_status=1" || { echo "ERROR: ERR trap overwritten" >&2; exit 1; }
            exit "$_status"
          ' _ "$work/activate.sh"
        }

        assert_installed() {
          for rel in .claude/skills .gemini/config/skills .agents/skills; do
            local d="$test_home/$rel/autopilot" f="$test_home/$rel/autopilot/SKILL.md"
            [ ! -L "$d" ] && [ -d "$d" ] || fail "$d が実体ディレクトリではない"
            [ ! -L "$f" ] && [ -f "$f" ] || fail "$f が実体ファイルではない"
            for p in "$(readlink -f "$d")" "$(readlink -f "$f")"; do
              case "$p" in /nix/store/*) fail "$d の realpath が /nix/store を指している: $p" ;; esac
            done
            cmp -s "$srcSkillFile" "$f" || fail "$f の内容が一致しない"
            [ "$(stat -c '%a' "$d")" = "700" ] || fail "$d のモードが 700 ではない"
            [ "$(stat -c '%a' "$f")" = "600" ] || fail "$f のモードが 600 ではない"
          done
        }

        # 初回実行
        run_activate
        [ "$(stat -c '%a' "$test_home")" = "755" ] || fail "ホームのモードが変更された"
        for d in .claude .claude/skills .gemini .gemini/config .gemini/config/skills .agents .agents/skills; do
          [ "$(stat -c '%a' "$test_home/$d")" = "700" ] || fail "$d のモードが 700 ではない"
        done
        assert_installed
        grep -qF -- "-hR -- testuser:users " "$chown_log" || fail "chown -hR が呼ばれていない"
        grep -qF -- "-h -- testuser:users $test_home/.claude/skills" "$chown_log" || fail "chown -h が呼ばれていない"

        # 既存 symlink（有効・リンク切れ）・通常ファイルからの移行と管理外エントリ保護
        rm -rf "$test_home/.claude/skills/autopilot" "$test_home/.gemini/config/skills/autopilot" "$test_home/.agents/skills/autopilot"
        ln -s "$srcSkillFile" "$test_home/.claude/skills/autopilot"
        ln -s "/nonexistent/broken-target" "$test_home/.gemini/config/skills/autopilot"
        echo "regular file" > "$test_home/.agents/skills/autopilot"
        mkdir -p "$test_home/.claude/skills/synced" "$test_home/.claude/skills/.trash" "$test_home/.gemini/config/skills/custom"
        echo "keep-synced" > "$test_home/.claude/skills/synced/keep.txt"
        echo "keep-trash" > "$test_home/.claude/skills/.trash/old.txt"
        echo "keep-custom" > "$test_home/.gemini/config/skills/custom/note.md"

        run_activate
        assert_installed
        [ "$(cat "$test_home/.claude/skills/synced/keep.txt")" = "keep-synced" ] || fail "synced が破壊された"
        [ "$(cat "$test_home/.claude/skills/.trash/old.txt")" = "keep-trash" ] || fail ".trash が破壊された"
        [ "$(cat "$test_home/.gemini/config/skills/custom/note.md")" = "keep-custom" ] || fail "custom が破壊された"

        # 古い実体ディレクトリからの更新追従・不要ファイル削除・一時ディレクトリ非残留・冪等再実行
        echo "stale" > "$test_home/.claude/skills/autopilot/SKILL.md"
        echo "obsolete" > "$test_home/.claude/skills/autopilot/obsolete.txt"
        mkdir -p "$test_home/.claude/skills/autopilot/old-sub"
        run_activate
        assert_installed
        [ ! -e "$test_home/.claude/skills/autopilot/obsolete.txt" ] && [ ! -e "$test_home/.claude/skills/autopilot/old-sub" ] || fail "不要ファイルが残留"
        for d in .claude/skills .gemini/config/skills .agents/skills; do
          ! compgen -G "$test_home/$d/.autopilot5-*" >/dev/null || fail "一時ディレクトリが残留: $d"
        done
        run_activate
        assert_installed

        # symlink のスキル置き場・祖先ディレクトリは拒否しリンク先を変更しない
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
