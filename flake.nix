{
  description = "autopilot - Orca 上の窓口エージェントから任された仕事を裏で完走させる";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    {
      self,
      nixpkgs,
      flake-utils,
    }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs { inherit system; };
      in
      {
        packages.autopilot-run = pkgs.callPackage ./nix/package.nix { };
        packages.default = self.packages.${system}.autopilot-run;

        devShells.default = pkgs.mkShell {
          packages = [
            pkgs.bun
            pkgs.git
            pkgs.gh
            pkgs.gitleaks
          ];
        };

        checks = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux (
          let
            testHomePlaceholder = "/var/empty/autopilot5-test-home";
            evalSys = nixpkgs.lib.nixosSystem {
              inherit system;
              modules = [
                ./nix/module.nix
                {
                  system.stateVersion = "25.05";
                  users.users.testuser = {
                    isNormalUser = true;
                    group = "users";
                    home = testHomePlaceholder;
                  };
                  programs.autopilot5 = {
                    enable = true;
                    user = "testuser";
                    package = self.packages.${system}.autopilot-run;
                  };
                }
              ];
            };
            tmpfilesText = builtins.concatStringsSep "\n" evalSys.config.systemd.tmpfiles.rules;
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
                  tmpfilesRules = tmpfilesText;
                  activationScript = activationCfg.text;
                  activationDeps = builtins.concatStringsSep "," activationCfg.deps;
                  srcSkillFile = ./home/skills/autopilot/SKILL.md;
                  passAsFile = [
                    "tmpfilesRules"
                    "activationScript"
                  ];
                }
                ''
                  set -euo pipefail

                  # 1. activationScripts の deps と tmpfiles.rules の検証
                  if [ "$activationDeps" != "users" ]; then
                    echo "ERROR: expected activationScripts.autopilot5Skills.deps to be 'users', got '$activationDeps'" >&2
                    exit 1
                  fi

                  rules_file="$tmpfilesRulesPath"
                  if grep -qE '^L\+ .*\.claude/skills/|^L\+ .*\.gemini/config/skills/|^L\+ .*\.agents/skills/' "$rules_file"; then
                    echo "ERROR: tmpfiles.rules にスキル用の L+ ルールが残っている" >&2
                    cat "$rules_file" >&2
                    exit 1
                  fi

                  for expected in \
                    "d ${testHomePlaceholder}/.claude/skills 0700 testuser users -" \
                    "d ${testHomePlaceholder}/.gemini/config/skills 0700 testuser users -" \
                    "d ${testHomePlaceholder}/.agents/skills 0700 testuser users -" \
                    "L+ ${testHomePlaceholder}/.claude/CLAUDE.md " \
                    "L+ ${testHomePlaceholder}/.gemini/AGENTS.md " \
                    "L+ ${testHomePlaceholder}/.codex/AGENTS.md " \
                    "d ${testHomePlaceholder}/.local/bin 0755 testuser users -" \
                    "L+ ${testHomePlaceholder}/.local/bin/gh "
                  do
                    if ! grep -qF "$expected" "$rules_file"; then
                      echo "ERROR: tmpfiles.rules に期待するルールが無い: $expected" >&2
                      cat "$rules_file" >&2
                      exit 1
                    fi
                  done

                  # 2. activation スクリプトの実行検証（非 root サンドボックス用に chown ラッパーを用意）
                  work="$(mktemp -d)"
                  trap 'rm -rf "$work"' EXIT

                  mkdir -p "$work/bin"
                  chown_log="$work/chown.log"
                  cat > "$work/bin/chown" <<EOF
                  #!${pkgs.bash}/bin/bash
                  set -eu
                  echo "\$*" >> "$chown_log"
                  target=""
                  owner=""
                  for arg in "\$@"; do
                    case "\$arg" in
                      -h|-R|-hR|-Rh) ;;
                      --) ;;
                      -*) echo "unexpected chown option: \$arg" >&2; exit 1 ;;
                      *)
                        if [ -z "\$owner" ]; then
                          owner="\$arg"
                        else
                          target="\$arg"
                        fi
                        ;;
                    esac
                  done
                  if [ "\$owner" != "testuser:users" ]; then
                    echo "ERROR: unexpected chown owner: \$owner" >&2
                    exit 1
                  fi
                  if [ -z "\$target" ] || [ ! -e "\$target" ]; then
                    echo "ERROR: chown target missing: \$target" >&2
                    exit 1
                  fi
                  EOF
                  chmod 0755 "$work/bin/chown"

                  test_home="$work/home"
                  mkdir -p "$test_home"
                  chmod 0755 "$test_home"

                  sed "s|${testHomePlaceholder}|$test_home|g" "$activationScriptPath" > "$work/activate.sh"

                  run_activate() {
                    : > "$chown_log"
                    PATH="$work/bin:$PATH" ${pkgs.bash}/bin/bash -c '
                      _status=0
                      trap "_status=1" ERR
                      source "$1"
                      trap -p ERR | grep -q "_status=1" || {
                        echo "ERROR: activation snippet overwrote ERR trap" >&2
                        exit 1
                      }
                      exit "$_status"
                    ' _ "$work/activate.sh"
                  }

                  assert_installed() {
                    local agent_skills="$1"
                    local skill_dir="$test_home/$agent_skills/autopilot"
                    local skill_file="$skill_dir/SKILL.md"
                    if [ -L "$skill_dir" ] || [ ! -d "$skill_dir" ]; then
                      echo "ERROR: $skill_dir が実体ディレクトリではない" >&2
                      exit 1
                    fi
                    if [ -L "$skill_file" ] || [ ! -f "$skill_file" ]; then
                      echo "ERROR: $skill_file が実体ファイルではない" >&2
                      exit 1
                    fi
                    local real_dir real_file
                    real_dir="$(readlink -f "$skill_dir")"
                    real_file="$(readlink -f "$skill_file")"
                    case "$real_dir" in
                      /nix/store/*) echo "ERROR: $skill_dir の realpath が /nix/store を指している: $real_dir" >&2; exit 1 ;;
                    esac
                    case "$real_file" in
                      /nix/store/*) echo "ERROR: $skill_file の realpath が /nix/store を指している: $real_file" >&2; exit 1 ;;
                    esac
                    cmp -s "$srcSkillFile" "$skill_file" || {
                      echo "ERROR: $skill_file の内容が一致しない" >&2
                      exit 1
                    }
                    [ "$(stat -c '%a' "$skill_dir")" = "700" ] || {
                      echo "ERROR: $skill_dir のモードが 700 ではない: $(stat -c '%a' "$skill_dir")" >&2
                      exit 1
                    }
                    [ "$(stat -c '%a' "$skill_file")" = "600" ] || {
                      echo "ERROR: $skill_file のモードが 600 ではない: $(stat -c '%a' "$skill_file")" >&2
                      exit 1
                    }
                  }

                  # シナリオ A: 未配置状態からの初回実行
                  run_activate
                  [ "$(stat -c '%a' "$test_home")" = "755" ] || {
                    echo "ERROR: ホーム自体のパーミッションが変更された" >&2
                    exit 1
                  }
                  for d in .claude .claude/skills .gemini .gemini/config .gemini/config/skills .agents .agents/skills; do
                    [ "$(stat -c '%a' "$test_home/$d")" = "700" ] || {
                      echo "ERROR: $d のモードが 700 ではない" >&2
                      exit 1
                    }
                  done
                  assert_installed ".claude/skills"
                  assert_installed ".gemini/config/skills"
                  assert_installed ".agents/skills"
                  grep -qF -- "-hR -- testuser:users " "$chown_log" || {
                    echo "ERROR: chown -hR -- testuser:users が呼ばれていない" >&2
                    cat "$chown_log" >&2
                    exit 1
                  }
                  grep -qF -- "-h -- testuser:users $test_home/.claude/skills" "$chown_log" || {
                    echo "ERROR: 祖先ディレクトリへの chown -h が呼ばれていない" >&2
                    cat "$chown_log" >&2
                    exit 1
                  }

                  # シナリオ B: 既存 symlink（有効・リンク切れ）・非ディレクトリからの移行と非管理エントリ保護
                  rm -rf "$test_home/.claude/skills/autopilot" \
                         "$test_home/.gemini/config/skills/autopilot" \
                         "$test_home/.agents/skills/autopilot"
                  ln -s "$srcSkillFile" "$test_home/.claude/skills/autopilot"
                  ln -s "/nonexistent/broken-target" "$test_home/.gemini/config/skills/autopilot"
                  echo "regular file" > "$test_home/.agents/skills/autopilot"

                  mkdir -p "$test_home/.claude/skills/synced" "$test_home/.claude/skills/.trash"
                  echo "keep-synced" > "$test_home/.claude/skills/synced/keep.txt"
                  echo "keep-trash" > "$test_home/.claude/skills/.trash/old.txt"
                  mkdir -p "$test_home/.gemini/config/skills/custom"
                  echo "keep-custom" > "$test_home/.gemini/config/skills/custom/note.md"

                  run_activate
                  assert_installed ".claude/skills"
                  assert_installed ".gemini/config/skills"
                  assert_installed ".agents/skills"
                  [ "$(cat "$test_home/.claude/skills/synced/keep.txt")" = "keep-synced" ]
                  [ "$(cat "$test_home/.claude/skills/.trash/old.txt")" = "keep-trash" ]
                  [ "$(cat "$test_home/.gemini/config/skills/custom/note.md")" = "keep-custom" ]

                  # シナリオ C: 古い実体ディレクトリからの更新追従と不要ファイル削除
                  echo "stale content" > "$test_home/.claude/skills/autopilot/SKILL.md"
                  echo "obsolete" > "$test_home/.claude/skills/autopilot/obsolete.txt"
                  mkdir -p "$test_home/.claude/skills/autopilot/old-sub"
                  echo "old" > "$test_home/.claude/skills/autopilot/old-sub/x.txt"

                  run_activate
                  assert_installed ".claude/skills"
                  if [ -e "$test_home/.claude/skills/autopilot/obsolete.txt" ] || [ -e "$test_home/.claude/skills/autopilot/old-sub" ]; then
                    echo "ERROR: 旧世代の不要ファイルが削除されていない" >&2
                    exit 1
                  fi
                  [ "$(cat "$test_home/.claude/skills/synced/keep.txt")" = "keep-synced" ]
                  [ "$(cat "$test_home/.claude/skills/.trash/old.txt")" = "keep-trash" ]

                  # 作業用一時ディレクトリが残留していないこと
                  for d in .claude/skills .gemini/config/skills .agents/skills; do
                    if compgen -G "$test_home/$d/.autopilot5-*" > /dev/null; then
                      echo "ERROR: 一時ディレクトリが残留している: $test_home/$d" >&2
                      ls -la "$test_home/$d" >&2
                      exit 1
                    fi
                  done

                  # シナリオ D: 冪等再実行
                  run_activate
                  assert_installed ".claude/skills"
                  assert_installed ".gemini/config/skills"
                  assert_installed ".agents/skills"

                  # シナリオ E: 祖先またはスキル置き場が symlink の場合は拒否し、リンク先を変更しない
                  protected_target="$work/protected_target"
                  mkdir -p "$protected_target"
                  chmod 0755 "$protected_target"
                  rm -rf "$test_home/.claude/skills"
                  ln -s "$protected_target" "$test_home/.claude/skills"
                  if run_activate 2>/dev/null; then
                    echo "ERROR: symlink のスキル置き場を拒否しなかった" >&2
                    exit 1
                  fi
                  [ "$(stat -c '%a' "$protected_target")" = "755" ] || {
                    echo "ERROR: symlink 先のパーミッションが変更された" >&2
                    exit 1
                  }
                  if [ -e "$protected_target/autopilot" ]; then
                    echo "ERROR: symlink 先へスキルが配置された" >&2
                    exit 1
                  fi

                  rm -rf "$test_home/.claude"
                  ln -s "$protected_target" "$test_home/.claude"
                  if run_activate 2>/dev/null; then
                    echo "ERROR: symlink の祖先ディレクトリを拒否しなかった" >&2
                    exit 1
                  fi
                  [ "$(stat -c '%a' "$protected_target")" = "755" ] || {
                    echo "ERROR: 祖先 symlink 先のパーミッションが変更された" >&2
                    exit 1
                  }

                  touch "$out"
                '';
          }
        );
      }
    )
    // {
      nixosModules.autopilot5 =
        { pkgs, lib, ... }:
        {
          imports = [ ./nix/module.nix ];
          programs.autopilot5.package =
            lib.mkDefault
              self.packages.${pkgs.stdenv.hostPlatform.system}.autopilot-run;
        };
      nixosModules.default = self.nixosModules.autopilot5;
    };
}
