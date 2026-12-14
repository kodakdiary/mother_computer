# 運営の使い捨てタスク（ops/reset.sh・ops/sale-window.sh）の共通部分（12/10 GPT のレビュー⑫）。
# API と同じタスク定義でコマンドだけ差し替えて動かすので、課題の仕掛け（faults）で同居コンテナがいるとそのまま一緒に動く。
#
# onetask_overrides <タスク定義> <コマンドの本文> <追加の環境変数の JSON 配列>
#   → run-task の --overrides の JSON を標準出力に。
#   - DB の遅れの仕掛け（db_delay）が on だと、アプリの DB_HOST は同じタスクの中継（127.0.0.1）・TLS の証明書の設定は消えている。
#     運営の道具は中継を通さず DB に直に（verify-full の TLS で）つなぐ：中継の設定（proxy コンテナの PG_HOST・PG_PORT・PG_CA）から
#     DB_HOST・DB_PORT・DB_SSL_ROOT_CERT を上書きする（遅れを足された接続で初期化すると何分もかかり、途中で時間切れになるため）。
#   - CPU を取る同居コンテナ（agent）がいれば、そのコマンドを「何もしないで待つ」に差し替える（運営の処理を遅くしない）。
#   - 中継がいるのにその設定が読めなければ止まる（黙って中継へ TLS でつなぎに行って失敗するより先に分かるように）。
# onetask_exit_code <クラスター> <タスク ID> [コンテナ名=api]
#   → そのコンテナの終了コード（並び順ではなく名前で探す。同居コンテナが先に並んでも取り違えない）。無ければ空
# 使う前に AWS（aws の実体。偽物にも差し替えられる）を決めておく。

onetask_overrides() {
  local td=$1 code=$2 env=${3:-[]} defs
  defs=$("$AWS" ecs describe-task-definition --task-definition "$td" --query 'taskDefinition.containerDefinitions' --output json) || { echo "タスク定義（$td）を読めない" >&2; return 1; }
  node -e '
    const [defs, code, extra] = process.argv.slice(1).map((s, i) => (i === 1 ? s : JSON.parse(s)));
    const byName = (n) => defs.find((d) => d.name === n);
    const envOf = (d) => Object.fromEntries((d?.environment || []).map((e) => [e.name, e.value]));
    const api = byName("api");
    if (!api) { console.error("タスク定義に api のコンテナが無い"); process.exit(1); }
    const a = envOf(api), p = envOf(byName("proxy"));
    const env = [...extra];
    if (a.DB_HOST === "127.0.0.1" || p.PG_HOST) {
      if (!p.PG_HOST || !p.PG_PORT || !p.PG_CA) { console.error("DB の中継（proxy）がいるのに、DB の直の接続先（PG_HOST・PG_PORT・PG_CA）を読めない"); process.exit(1); }
      env.push({ name: "DB_HOST", value: p.PG_HOST }, { name: "DB_PORT", value: p.PG_PORT }, { name: "DB_SSL_ROOT_CERT", value: p.PG_CA });
    }
    const ov = [{ name: "api", command: ["node", "-e", code], environment: env }];
    if (byName("agent")) ov.push({ name: "agent", command: ["node", "-e", "setInterval(()=>{},3600000)"] });
    process.stdout.write(JSON.stringify({ containerOverrides: ov }));' "$defs" "$code" "$env"
}

onetask_exit_code() {
  local c=$1 tid=$2 name=${3:-api} js
  js=$("$AWS" ecs describe-tasks --cluster "$c" --tasks "$tid" --query 'tasks[0].containers[].{name:name,exitCode:exitCode}' --output json) || return 1
  node -e 'const x=(JSON.parse(process.argv[1])||[]).find((c)=>c.name===process.argv[2]);process.stdout.write(x&&x.exitCode!=null?String(x.exitCode):"")' "$js" "$name"
}
