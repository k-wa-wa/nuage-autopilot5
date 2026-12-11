# エージェントが動くホストに autopilot を入れる NixOS モジュール。
#
# - autopilot-run を PATH に入れる。
# - home/ の共通ルールを、各エージェント CLI がホーム全体で読む場所へ symlink し、
#   home/skills/ のスキルを各エージェントのスキル置き場へ実体ファイルとしてコピー配置する。
#   リポジトリの .agents/skills ではそのリポジトリでしか効かないため、ホーム側に置く。
#   共通ルールの後ろには、ホストが渡すルール (extraRules) を足す。
#   codex のルールには、最後に home/codex.md を足す。
# - 段階ごとのモデルの並び (models.yaml) を /etc/autopilot5/models.yaml に置く。
#
# ~/.claude/settings.json などエージェントや Orca が書き換えるファイルには触れない。
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.programs.autopilot5;
  home = config.users.users.${cfg.user}.home;
  group = config.users.users.${cfg.user}.group;
  # home/AGENTS.md (窓口としてのルール) の後ろに、ホストが渡すルールを足す。
  rules = pkgs.writeText "AGENTS.md" (
    lib.concatMapStringsSep "\n" builtins.readFile ([ ../home/AGENTS.md ] ++ cfg.extraRules)
  );
  # codex には、取り違えやすい読み方を補うルールを最後に足す。
  codexRules = pkgs.writeText "AGENTS.md" (
    lib.concatMapStringsSep "\n" builtins.readFile (
      [ ../home/AGENTS.md ] ++ cfg.extraRules ++ [ ../home/codex.md ]
    )
  );
  skills = ../home/skills;

  # エージェントごとの「ホーム全体で読む共通ルール」と「スキル置き場」。
  targets = {
    claude = {
      rules = ".claude/CLAUDE.md";
      skills = ".claude/skills";
    };
    agy = {
      rules = ".gemini/AGENTS.md";
      skills = ".gemini/config/skills";
    };
    codex = {
      rules = ".codex/AGENTS.md";
      skills = ".agents/skills";
    };
  };

  skillNames = builtins.attrNames (
    lib.filterAttrs (_: type: type == "directory") (builtins.readDir skills)
  );

  # 書き間違いは実行時ではなくビルド時に落とす (autoUpgrade が失敗として見える)。
  checkedModels = pkgs.runCommand "autopilot5-models.yaml" { } ''
    export HOME=$TMPDIR
    ${lib.getExe cfg.package} models --file ${cfg.models}
    cp ${cfg.models} $out
  '';

  # "a/b/c" → [ "a" "a/b" "a/b/c" ]。新しいホストでは途中のディレクトリも無い。
  ancestors =
    path:
    let
      parts = lib.splitString "/" path;
    in
    builtins.genList (i: lib.concatStringsSep "/" (lib.take (i + 1) parts)) (builtins.length parts);

  rulesFor =
    agent:
    let
      t = targets.${agent};
      dirs = lib.unique (ancestors (builtins.dirOf t.rules) ++ ancestors t.skills);
    in
    # エージェントの認証情報も入る場所なので、本人以外は読めないようにする。
    map (d: "d ${home}/${d} 0700 ${cfg.user} ${group} -") dirs
    ++ [ "L+ ${home}/${t.rules} - - - - ${if agent == "codex" then codexRules else rules}" ];

  ownerGroup = "${cfg.user}:${group}";

  # symlink 解決先が /nix/store になると agy 1.5.29+ の境界チェックで読めなくなるため、
  # スキルは一時ディレクトリへ実体コピー・権限設定したうえで差し替える。
  skillSyncScriptFor =
    agent:
    let
      t = targets.${agent};
      skillsDir = "${home}/${t.skills}";
      homeArg = lib.escapeShellArg home;
      skillsDirArg = lib.escapeShellArg skillsDir;
      ownerGroupArg = lib.escapeShellArg ownerGroup;
      homeCheck = ''
        (
          set -eu
          home_dir=${homeArg}
          if [ ! -d "$home_dir" ]; then
            echo "autopilot5: home directory missing or not a directory: $home_dir" >&2
            exit 1
          fi
        )
      '';
      dirCommands = lib.concatMapStringsSep "\n" (
        d:
        let
          dirPath = lib.escapeShellArg "${home}/${d}";
        in
        ''
          (
            set -eu
            dir=${dirPath}
            if [ -L "$dir" ]; then
              echo "autopilot5: refusing symlink directory: $dir" >&2
              exit 1
            fi
            if [ ! -e "$dir" ]; then
              mkdir -m 0700 -- "$dir"
            elif [ ! -d "$dir" ]; then
              echo "autopilot5: expected directory, found non-directory: $dir" >&2
              exit 1
            fi
            chown -h -- ${ownerGroupArg} "$dir"
            if [ -L "$dir" ] || [ ! -d "$dir" ]; then
              echo "autopilot5: refusing symlink or non-directory: $dir" >&2
              exit 1
            fi
            chmod 0700 -- "$dir"
          )
        ''
      ) (ancestors t.skills);
      skillCommands = lib.concatMapStringsSep "\n" (
        s:
        let
          srcDir = lib.escapeShellArg "${skills}/${s}/.";
          dstPath = lib.escapeShellArg "${skillsDir}/${s}";
        in
        ''
          (
            set -eu
            skills_dir=${skillsDirArg}
            dst=${dstPath}
            tmp=""
            old=""
            cleanup() {
              if [ -n "$tmp" ]; then
                rm -rf -- "$tmp"
              fi
              if [ -n "$old" ]; then
                chmod -R u+rwX -- "$old" 2>/dev/null || true
                rm -rf -- "$old"
              fi
            }
            trap cleanup EXIT

            if [ -L "$skills_dir" ] || [ ! -d "$skills_dir" ]; then
              echo "autopilot5: refusing symlink or missing skills directory: $skills_dir" >&2
              exit 1
            fi

            tmp="$(mktemp -d "$skills_dir/.autopilot5-tmp.XXXXXX")"
            cp -RL --no-preserve=ownership -- ${srcDir} "$tmp"
            chmod -R u+w,go-rwx -- "$tmp"
            chown -hR -- ${ownerGroupArg} "$tmp"

            if [ -L "$dst" ]; then
              rm -f -- "$dst"
              mv -T -- "$tmp" "$dst"
              tmp=""
            elif [ -d "$dst" ]; then
              old="$(mktemp -d "$skills_dir/.autopilot5-old.XXXXXX")"
              mv -T -- "$dst" "$old/dir"
              if ! mv -T -- "$tmp" "$dst"; then
                mv -T -- "$old/dir" "$dst" || true
                rmdir -- "$old" || true
                old=""
                exit 1
              fi
              tmp=""
              chmod -R u+rwX -- "$old" 2>/dev/null || true
              rm -rf -- "$old"
              old=""
            elif [ -e "$dst" ]; then
              rm -f -- "$dst"
              mv -T -- "$tmp" "$dst"
              tmp=""
            else
              mv -T -- "$tmp" "$dst"
              tmp=""
            fi
          )
        ''
      ) skillNames;
    in
    homeCheck + "\n" + dirCommands + "\n" + skillCommands;

  checkedTaskConfig =
    name: task:
    let
      resolvedMemory =
        if task.memory == null then
          null
        else
          {
            repo = if task.memory.repo != null then task.memory.repo else cfg.taskDefaults.memoryRepo;
            inherit (task.memory) file maxLines;
          };
      resolvedPrecheck =
        if task.precheck == null then
          null
        else
          {
            inherit (task.precheck) command;
            timeoutSec =
              if task.precheck.timeoutSec != null then
                task.precheck.timeoutSec
              else
                cfg.taskDefaults.precheckTimeoutSec;
          };
      raw = pkgs.writeText "autopilot-task-${name}.json" (
        builtins.toJSON {
          inherit name;
          soulFile = "${task.soul}";
          inherit (task) agent level;
          trigger = {
            inherit (task.trigger) type schedule;
          };
          precheck = resolvedPrecheck;
          memory = resolvedMemory;
          workdir = if task.workdir != null then task.workdir else cfg.taskDefaults.workdir;
          timeoutSec = if task.timeoutSec != null then task.timeoutSec else cfg.taskDefaults.timeoutSec;
        }
      );
    in
    pkgs.runCommand "autopilot-task-${name}-config.json" { } ''
      export HOME=$TMPDIR
      ${cfg.package}/bin/autopilot-task check-config --file ${raw}
      cp ${raw} $out
    '';

  checkedSlackBotConfig =
    name: bot:
    let
      raw = pkgs.writeText "autopilot-slack-bot-${name}.json" (
        builtins.toJSON {
          inherit name;
          soulFile = "${bot.soul}";
          inherit (bot) agent level;
          apiBaseUrl = if bot.apiBaseUrl != null then bot.apiBaseUrl else cfg.slackBotDefaults.apiBaseUrl;
          botTokenFile =
            if bot.botTokenFile != null then bot.botTokenFile else cfg.slackBotDefaults.botTokenFile;
          appTokenFile =
            if bot.appTokenFile != null then bot.appTokenFile else cfg.slackBotDefaults.appTokenFile;
          workdir = if bot.workdir != null then bot.workdir else cfg.slackBotDefaults.workdir;
          timeoutSec = if bot.timeoutSec != null then bot.timeoutSec else cfg.slackBotDefaults.timeoutSec;
          concurrency = if bot.concurrency != null then bot.concurrency else cfg.slackBotDefaults.concurrency;
        }
      );
    in
    pkgs.runCommand "autopilot-slack-bot-${name}-config.json" { } ''
      export HOME=$TMPDIR
      ${cfg.package}/bin/autopilot-slack-bot check-config --file ${raw}
      cp ${raw} $out
    '';

  servicePath = [
    cfg.package
    "${home}/.local"
    "${home}/.config/orca/cli"
    "/etc/profiles/per-user/${cfg.user}"
    "/run/wrappers"
    "/run/current-system/sw"
  ];
in
{
  options.programs.autopilot5 = {
    enable = lib.mkEnableOption "autopilot（窓口エージェントから任された仕事を裏で完走させる）";

    package = lib.mkOption {
      type = lib.types.package;
      description = "使用する autopilot-run パッケージ。";
    };

    user = lib.mkOption {
      type = lib.types.str;
      example = "nixos";
      description = "エージェントを動かすユーザー。このユーザーのホームに共通ルールとスキルを置く。";
    };

    models = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      example = lib.literalExpression "./models.yaml";
      description = ''
        担当の優先順 (roles.impl / roles.review) と段階 (high / standard / light) ごとのモデルの並び。エージェント → 段階 → 前から順に試すモデルで書く。
        モデルは頻繁に変わるので、モデル名はこのファイルだけに書く。null なら各 CLI の既定モデルで動く。
      '';
    };

    extraRules = lib.mkOption {
      type = lib.types.listOf lib.types.path;
      default = [ ];
      example = lib.literalExpression "[ inputs.nix-config.lib.agentRules ]";
      description = ''
        共通ルール (home/AGENTS.md) の後ろに足すルール。
        人間個人の約束 (言葉・進め方など) のように、autopilot の外で決めて他のホストとも共有するものを置く。
      '';
    };

    agents = lib.mkOption {
      type = lib.types.listOf (lib.types.enum (builtins.attrNames targets));
      default = builtins.attrNames targets;
      description = "共通ルールとスキルを配るエージェント CLI。";
    };

    taskDefaults = {
      envFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "タスク用 systemd サービスに読み込む既定の EnvironmentFile パス。";
      };
      memoryRepo = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "タスクの記憶機能で使う既定の git リポジトリパス。";
      };
      workdir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "タスクの既定の作業ディレクトリ。null 時はランナーがタスク専用ディレクトリを自動作成する。";
      };
      timeoutSec = lib.mkOption {
        type = lib.types.ints.positive;
        default = 3600;
        description = "タスク実行の既定タイムアウト秒数。";
      };
      precheckTimeoutSec = lib.mkOption {
        type = lib.types.ints.positive;
        default = 60;
        description = "precheck コマンドの既定タイムアウト秒数。";
      };
    };

    tasks = lib.mkOption {
      default = { };
      description = "定期実行する自律タスクの定義。";
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            soul = lib.mkOption {
              type = lib.types.path;
              description = "タスクの指示書（SOUL.md）のパス。Nix パスリテラル（例: ./SOUL.md）またはストアパスで指定する。";
            };
            agent = lib.mkOption {
              type = lib.types.nullOr (
                lib.types.enum [
                  "claude"
                  "agy"
                  "codex"
                ]
              );
              default = null;
              description = "使用するエージェント CLI。null 時は models.yaml の roles.impl 順で実行する。";
            };
            level = lib.mkOption {
              type = lib.types.enum [
                "high"
                "standard"
                "light"
              ];
              default = "standard";
              description = "タスク実行で使う賢さ段階。";
            };
            trigger = lib.mkOption {
              description = "タスクの起動トリガー。";
              type = lib.types.submodule {
                options = {
                  type = lib.mkOption {
                    type = lib.types.enum [ "cron" ];
                    default = "cron";
                    description = "トリガー種別。";
                  };
                  schedule = lib.mkOption {
                    type = lib.types.str;
                    description = "systemd timer の OnCalendar 式。";
                  };
                };
              };
            };
            precheck = lib.mkOption {
              default = null;
              description = "エージェント起動前に実行する軽量チェック。失敗時はスキップする。";
              type = lib.types.nullOr (
                lib.types.submodule {
                  options = {
                    command = lib.mkOption {
                      type = lib.types.str;
                      description = "sh -c に渡す事前チェックコマンド。";
                    };
                    timeoutSec = lib.mkOption {
                      type = lib.types.nullOr lib.types.ints.positive;
                      default = null;
                      description = "事前チェックのタイムアウト秒数。null 時は taskDefaults.precheckTimeoutSec を使う。";
                    };
                  };
                }
              );
            };
            memory = lib.mkOption {
              default = null;
              description = "タスクの長期記憶設定。null 時は記憶機能を使わない。";
              type = lib.types.nullOr (
                lib.types.submodule {
                  options = {
                    repo = lib.mkOption {
                      type = lib.types.nullOr lib.types.str;
                      default = null;
                      description = "記憶を保存する git リポジトリパス。null 時は taskDefaults.memoryRepo を使う。";
                    };
                    file = lib.mkOption {
                      type = lib.types.str;
                      description = "記憶リポジトリ内の相対ファイルパス。";
                    };
                    maxLines = lib.mkOption {
                      type = lib.types.ints.positive;
                      default = 200;
                      description = "プロンプトへ読み込む末尾行数。";
                    };
                  };
                }
              );
            };
            workdir = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "タスク実行時の作業ディレクトリ。null 時は taskDefaults.workdir を使う。";
            };
            timeoutSec = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "タスク全体のタイムアウト秒数。null 時は taskDefaults.timeoutSec を使う。";
            };
            envFile = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "EnvironmentFile パス。null 時は taskDefaults.envFile を使う。";
            };
          };
        }
      );
    };

    slackBotDefaults = {
      apiBaseUrl = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Slack Bot 用 API ベース URL の既定値（環境変数 SLACK_API_BASE_URL が優先される）。";
      };
      botTokenFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Slack Bot 用トークンファイルの既定パス（環境変数 SLACK_BOT_TOKEN_FILE が優先される）。";
      };
      appTokenFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Slack App 用トークンファイルの既定パス（環境変数 SLACK_APP_TOKEN_FILE が優先される）。";
      };
      envFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Slack Bot 用 systemd サービスに読み込む既定の EnvironmentFile パス。";
      };
      workdir = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Slack Bot の既定の作業ディレクトリ。null 時はランナーが専用ディレクトリを自動作成する。";
      };
      timeoutSec = lib.mkOption {
        type = lib.types.ints.positive;
        default = 3600;
        description = "Slack Bot の 1 ターンあたりの既定タイムアウト秒数。";
      };
      concurrency = lib.mkOption {
        type = lib.types.ints.positive;
        default = 3;
        description = "異なるスレッドを同時に処理する既定の並列数。";
      };
    };

    slackBots = lib.mkOption {
      default = { };
      description = "Slack App 互換 Socket Mode で常駐稼働する調査・対応 Bot の定義。";
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            soul = lib.mkOption {
              type = lib.types.path;
              description = "Bot の指示書（SOUL.md）のパス。Nix パスリテラル（例: ./SOUL.md）またはストアパスで指定する。";
            };
            agent = lib.mkOption {
              type = lib.types.nullOr (
                lib.types.enum [
                  "claude"
                  "agy"
                  "codex"
                ]
              );
              default = null;
              description = "使用するエージェント CLI。null 時は models.yaml の roles.impl 順で実行する。";
            };
            level = lib.mkOption {
              type = lib.types.enum [
                "high"
                "standard"
                "light"
              ];
              default = "standard";
              description = "エージェント実行で使う賢さ段階。";
            };
            apiBaseUrl = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Slack 互換 Web API ベース URL。null 時は slackBotDefaults.apiBaseUrl を使う（実行時は SLACK_API_BASE_URL が優先）。";
            };
            botTokenFile = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Slack Bot トークンファイルパス。null 時は slackBotDefaults.botTokenFile を使う（実行時は SLACK_BOT_TOKEN_FILE が優先）。";
            };
            appTokenFile = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Slack App トークンファイルパス。null 時は slackBotDefaults.appTokenFile を使う（実行時は SLACK_APP_TOKEN_FILE が優先）。";
            };
            workdir = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "エージェント実行時の作業ディレクトリ。null 時は slackBotDefaults.workdir を使う。";
            };
            timeoutSec = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "1 ターンあたりのタイムアウト秒数。null 時は slackBotDefaults.timeoutSec を使う。";
            };
            concurrency = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "並行処理するスレッド数の上限。null 時は slackBotDefaults.concurrency を使う。";
            };
            envFile = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "EnvironmentFile パス。null 時は slackBotDefaults.envFile を使う。";
            };
          };
        }
      );
    };
  };

  config = lib.mkIf cfg.enable {
    assertions =
      lib.concatLists (
        lib.mapAttrsToList (name: task: [
          {
            assertion = lib.hasPrefix builtins.storeDir "${task.soul}";
            message = "programs.autopilot5.tasks.${name}.soul は文字列パスではなく Nix パスリテラル（例: ./SOUL.md）またはストアパスで指定すること";
          }
          {
            assertion = task.memory == null || task.memory.repo != null || cfg.taskDefaults.memoryRepo != null;
            message = "programs.autopilot5.tasks.${name}.memory.repo または programs.autopilot5.taskDefaults.memoryRepo を指定すること";
          }
        ]) cfg.tasks
      )
      ++ lib.mapAttrsToList (name: bot: {
        assertion = lib.hasPrefix builtins.storeDir "${bot.soul}";
        message = "programs.autopilot5.slackBots.${name}.soul は文字列パスではなく Nix パスリテラル（例: ./SOUL.md）またはストアパスで指定すること";
      }) cfg.slackBots;

    # atelier サーバー上のエージェントが叩く gh が安全ラッパーを経由するように高優先度で配備
    environment.systemPackages = [ (lib.hiPrio cfg.package) ];

    # 全リポジトリに効くシステム Git 設定（core.hooksPath）
    programs.git = {
      enable = lib.mkDefault true;
      config.core.hooksPath = "${cfg.package}/share/autopilot5/hooks";
    };

    environment.etc."autopilot5/models.yaml" = lib.mkIf (cfg.models != null) {
      source = checkedModels;
    };
    systemd.tmpfiles.rules = lib.concatMap rulesFor cfg.agents ++ [
      # home-manager や per-user プロファイルより PATH の前にある ~/.local/bin に安全ラッパーを配備
      "d ${home}/.local/bin 0755 ${cfg.user} ${group} -"
      "L+ ${home}/.local/bin/gh - - - - ${cfg.package}/bin/safe-gh"
    ];

    system.activationScripts.autopilot5Skills = {
      deps = [ "users" ];
      text = lib.concatMapStringsSep "\n" skillSyncScriptFor cfg.agents;
    };

    systemd.user.services =
      lib.mapAttrs' (
        name: task:
        let
          envFile = if task.envFile != null then task.envFile else cfg.taskDefaults.envFile;
          resolvedTimeoutSec =
            if task.timeoutSec != null then task.timeoutSec else cfg.taskDefaults.timeoutSec;
          resolvedPrecheckTimeoutSec =
            if task.precheck == null then
              0
            else if task.precheck.timeoutSec != null then
              task.precheck.timeoutSec
            else
              cfg.taskDefaults.precheckTimeoutSec;
        in
        lib.nameValuePair "autopilot-task-${name}" {
          description = "autopilot5 task: ${name}";
          unitConfig.ConditionUser = cfg.user;
          path = servicePath;
          serviceConfig = {
            Type = "oneshot";
            TimeoutStartSec = resolvedTimeoutSec + resolvedPrecheckTimeoutSec + 180;
            ExecStart = "${cfg.package}/bin/autopilot-task run --config ${checkedTaskConfig name task}";
          }
          // lib.optionalAttrs (envFile != null) {
            EnvironmentFile = "-${envFile}";
          };
        }
      ) cfg.tasks
      // lib.mapAttrs' (
        name: bot:
        let
          envFile = if bot.envFile != null then bot.envFile else cfg.slackBotDefaults.envFile;
        in
        lib.nameValuePair "autopilot-slack-bot-${name}" {
          description = "autopilot5 slack bot: ${name}";
          unitConfig.ConditionUser = cfg.user;
          wantedBy = [ "default.target" ];
          path = servicePath;
          serviceConfig = {
            Type = "simple";
            Restart = "always";
            RestartSec = 5;
            ExecStart = "${cfg.package}/bin/autopilot-slack-bot run --config ${checkedSlackBotConfig name bot}";
          }
          // lib.optionalAttrs (envFile != null) {
            EnvironmentFile = "-${envFile}";
          };
        }
      ) cfg.slackBots;

    systemd.user.timers = lib.mapAttrs' (
      name: task:
      lib.nameValuePair "autopilot-task-${name}" {
        description = "autopilot5 task timer: ${name}";
        unitConfig.ConditionUser = cfg.user;
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnCalendar = task.trigger.schedule;
          Persistent = false;
        };
      }
    ) cfg.tasks;
  };
}
