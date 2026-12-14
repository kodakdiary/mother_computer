#!/usr/bin/env python3
"""本番5チームの GitHub Actions、ECR、ECS を読み取り専用で照合する。"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess


ROOT = Path(__file__).resolve().parents[1]
TEAMS = tuple(f"team{i}" for i in range(1, 6))
SERVICES = ("api", "web", "worker")
REQUIRED_STEPS = {
    "test / api": ("テスト",),
    "test / web": ("型チェックとビルド",),
    "build": ("Docker イメージをビルド", "イメージを保存"),
    "deploy": ("今回のビルド成果物を取得", "ECR に登録して ECS に反映"),
}


class VerificationError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def run(args):
    env = os.environ | {
        "AWS_PAGER": "",
        "AWS_CLI_AUTO_PROMPT": "off",
        "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS": "true",
        "AWS_CLI_FILE_ENCODING": "UTF-8",
        "GH_PROMPT_DISABLED": "1",
    }
    try:
        result = subprocess.run(args, cwd=ROOT, env=env, capture_output=True, timeout=45)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise VerificationError(f"{Path(args[0]).name}: {type(error).__name__}") from None
    if result.returncode:
        # AWS/gh の本文には認証情報やリソースの値が含まれ得る。既知のエラー形式だけを残す。
        code = re.search(rb"An error occurred \(([A-Za-z0-9_]+)\)|HTTP ([0-9]{3})", result.stderr)
        detail = (code[1] or code[2]).decode("ascii") if code else f"exit {result.returncode}"
        raise VerificationError(f"{Path(args[0]).name} {' '.join(args[1:3])}: {detail}")
    return result.stdout.decode("utf-8")


def run_json(args):
    try:
        return json.loads(run(args))
    except (ValueError, UnicodeError):
        raise VerificationError(f"{Path(args[0]).name}: JSON 応答を解釈できない") from None


def executable(name, windows_paths):
    override = os.environ.get(f"TP_{name.upper()}_BIN")
    if override:
        return override
    return shutil.which(name) or next((str(path) for path in windows_paths if path.is_file()), name)


def load_targets():
    program_files = Path(os.environ.get("ProgramFiles", "C:/Program Files"))
    bash = executable("bash", (program_files / "Git/bin/bash.exe",))
    # 他の運営ツールと同じ対応表と確認済み ID の検査を通す。
    rows = run([bash, "-c", """
        source ops/lib/envmap.sh
        envmap_load || exit
        for team in ops team1 team2 team3 team4 team5; do
            printf '%s %s %s %s\n' "$team" "$(envmap_get "$team" account)" \
                "$(envmap_get "$team" region)" "$(envmap_get "$team" profile)"
        done
    """])
    targets = {}
    for row in rows.splitlines():
        team, account, region, profile = row.split()
        targets[team] = (account, region, profile)
    return targets


def workflow(gh, repo, sha, evidence):
    base = f"repos/{repo}/actions"
    result = gh(f"{base}/workflows/deploy.yml/runs", "-X", "GET",
                "-f", "branch=main", "-f", "event=push", "-f", f"head_sha={sha}",
                "-f", "per_page=100")
    runs = result["workflow_runs"]
    require(result["total_count"] <= len(runs), "実行が100件を超え、最新実行を確定できない")
    require(runs, "main HEAD の push に対応する deploy.yml の実行がない")
    current = max(runs, key=lambda item: (item["run_number"], item["run_attempt"]))
    attempt = current["run_attempt"]
    run_id = current["id"]
    evidence["run"] = {key: current[key] for key in (
        "id", "run_number", "run_attempt", "status", "conclusion", "html_url", "updated_at"
    )}
    require(current["head_sha"] == sha and current["head_branch"] == "main"
            and current["event"] == "push", "実行の SHA・ブランチ・イベントが一致しない")
    require(current["status"] == "completed" and current["conclusion"] == "success",
            f"実行結果: {current['status']} / {current['conclusion']}")

    # 失敗ジョブだけを再実行した場合は、前の試行の成功済みテストや build が使われる。
    jobs = {}
    for number in range(attempt, 0, -1):
        pages = gh(f"{base}/runs/{run_id}/attempts/{number}/jobs",
                   "-X", "GET", "-f", "per_page=100", "--paginate", "--slurp")
        for page in pages:
            for job in page["jobs"]:
                if job["name"] in REQUIRED_STEPS:
                    jobs.setdefault(job["name"], (number, job))
        if jobs.keys() == REQUIRED_STEPS.keys():
            break
    evidence["jobs"] = [
        {"name": name, "attempt": number, "conclusion": job["conclusion"],
         "steps": {step["name"]: step["conclusion"] for step in job["steps"]
                   if step["name"] in REQUIRED_STEPS[name]}}
        for name, (number, job) in jobs.items()
    ]
    require(jobs.keys() == REQUIRED_STEPS.keys(), "テスト・ビルド・デプロイのジョブが揃わない")
    require(jobs["deploy"][0] == attempt, "最新試行にデプロイジョブがない")
    for job in evidence["jobs"]:
        name = job["name"]
        require(job["conclusion"] == "success" and all(
            job["steps"].get(step) == "success" for step in REQUIRED_STEPS[name]
        ), f"{name}: 必須ジョブまたはステップが成功していない")
    evidence["build_attempt"] = jobs["build"][0]
    return current


def services_at(aws, app):
    result = aws("ecs", "describe-services", "--cluster", app, "--services", *SERVICES)
    rows = {row["serviceName"]: row for row in result["services"]}
    require(not result["failures"] and rows.keys() == set(SERVICES)
            and len(result["services"]) == len(SERVICES), "ECS の3サービスを取得できない")
    return {name: {
        "status": row["status"], "desired": row["desiredCount"], "running": row["runningCount"],
        "pending": row["pendingCount"], "task_definition": row["taskDefinition"],
        "deployments": [
            {key: item.get(key) for key in ("id", "status", "rolloutState", "taskDefinition")}
            for item in row["deployments"]
        ],
    } for name, row in rows.items()}


def tasks_at(aws, app, service):
    result = aws("ecs", "list-tasks", "--cluster", app, "--service-name", service,
                 "--desired-status", "RUNNING")
    return sorted(result["taskArns"])


def verify_tasks(aws, app, service, state, task_arns, digest):
    found = []
    for offset in range(0, len(task_arns), 100):
        batch = task_arns[offset:offset + 100]
        response = aws("ecs", "describe-tasks", "--cluster", app, "--tasks", *batch)
        require(not response["failures"] and sorted(task["taskArn"] for task in response["tasks"]) == batch,
                f"{service}: 稼働タスク一覧の応答が一致しない")
        for task in response["tasks"]:
            containers = [item for item in task["containers"] if item["name"] == service]
            require(task["lastStatus"] == task["desiredStatus"] == "RUNNING"
                    and task["taskDefinitionArn"] == state["task_definition"]
                    and task.get("healthStatus") != "UNHEALTHY"
                    and len(containers) == 1 and containers[0]["lastStatus"] == "RUNNING",
                    f"{service}: 実タスクの状態またはタスク定義が一致しない")
            found.append(containers[0].get("imageDigest"))
    state["running_digests"] = found
    require(all(value == digest for value in found), f"{service}: 実タスクと ECR の Digest が一致しない")


def verify_aws(aws, target, team, sha, run_info, expected_counts, evidence):
    account, region, profile = target
    require(region == "ap-northeast-1" and profile != "-", "本番のリージョンまたはプロファイルが不正")
    require(aws("sts", "get-caller-identity", "--query", "Account") == account,
            "AWS の実アカウントが対応表と一致しない")
    app = f"tp-{team}"
    registry = f"{account}.dkr.ecr.{region}.amazonaws.com"
    # タグは成果物のビルド試行ではなく、イメージを登録するデプロイ試行の番号を使う。
    tag = f"git-{sha}-{run_info['id']}-{run_info['run_attempt']}"
    evidence["ecr_tag"] = tag
    digests = evidence["ecr_digests"] = {}
    for image in ("api", "web"):
        rows = aws("ecr", "describe-images", "--repository-name", f"participant-{team}/{image}",
                   "--image-ids", f"imageTag={tag}", "--query", "imageDetails")
        require(len(rows) == 1 and rows[0]["registryId"] == account
                and tag in rows[0]["imageTags"] and re.fullmatch(r"sha256:[0-9a-f]{64}", rows[0]["imageDigest"]),
                f"{image}: 対象 ECR タグの Digest を確定できない")
        digests[image] = rows[0]["imageDigest"]

    snapshot = services_at(aws, app)
    evidence["services"] = {name: dict(state) for name, state in snapshot.items()}
    task_snapshots = {}
    for service, state in evidence["services"].items():
        expected_count = expected_counts[service]
        arn = state["task_definition"]
        prefix = f"arn:aws:ecs:{region}:{account}:task-definition/{app}-{service}:"
        require(re.fullmatch(re.escape(prefix) + r"[1-9][0-9]*", arn),
                f"{service}: タスク定義のアカウントまたは系列が一致しない")
        deployments = state["deployments"]
        require(state["status"] == "ACTIVE" and state["running"] == state["desired"] == expected_count
                and state["pending"] == 0 and len(deployments) == 1
                and deployments[0]["status"] == "PRIMARY" and deployments[0]["rolloutState"] == "COMPLETED"
                and deployments[0]["taskDefinition"] == arn, f"{service}: ECS の配置または台数が不一致")

        definition = aws("ecs", "describe-task-definition", "--task-definition", arn, "--include", "TAGS",
                         "--query", "{arn:taskDefinition.taskDefinitionArn,status:taskDefinition.status,"
                         "role:taskDefinition.executionRoleArn,"
                         "containers:taskDefinition.containerDefinitions[].{name:name,image:image},"
                         "runNumber:tags[?key=='ParticipantDeployRunNumber'].value}")
        image = "api" if service == "worker" else service
        digest = digests[image]
        expected_image = f"{registry}/participant-{team}/{image}@{digest}"
        state["definition_image"] = [item["image"] for item in definition["containers"]
                                     if item["name"] == service]
        state["deploy_run_number"] = definition["runNumber"]
        require(definition["arn"] == arn and definition["status"] == "ACTIVE"
                and definition["role"] == f"arn:aws:iam::{account}:role/participant-{team}-execution"
                and state["definition_image"] == [expected_image]
                and definition["runNumber"] == [str(run_info["run_number"])],
                f"{service}: 稼働版のイメージ・ロール・実行番号が対象デプロイと一致しない")

        task_arns = task_snapshots[service] = tasks_at(aws, app, service)
        require(len(task_arns) == expected_count, f"{service}: 稼働タスクの数が一致しない")
        verify_tasks(aws, app, service, state, task_arns, digest)

    require(all(tasks_at(aws, app, name) == arns for name, arns in task_snapshots.items())
            and services_at(aws, app) == snapshot, "照合中に ECS の稼働状態が変わった。安定後に再確認")


def verify(team, target, ops_account, gh_bin, aws_bin, expected_counts):
    account, region, profile = target
    repo = f"mother-computer/techcon-2026-MothCom-Travel-team0{team[-1]}"
    ref = f"repos/{repo}/git/ref/heads/main"
    evidence = {"team": team, "repository": f"https://github.com/{repo}", "result": "UNVERIFIED"}

    def gh(*args):
        return run_json([gh_bin, "api", *args])

    def aws(*args):
        return run_json([aws_bin, *args, "--profile", profile, "--region", region,
                         "--output", "json", "--no-cli-pager"])

    try:
        require(account != ops_account, "チームが運営アカウントを指している")
        sha = evidence["sha"] = gh(ref)["object"]["sha"]
        require(re.fullmatch(r"[0-9a-f]{40}", sha), "GitHub main の SHA が不正")
        run_info = workflow(gh, repo, sha, evidence)
        verify_aws(aws, target, team, sha, run_info, expected_counts, evidence)
        require(gh(ref)["object"]["sha"] == sha, "照合中に GitHub main が更新された")
        latest_run = gh(f"repos/{repo}/actions/runs/{run_info['id']}")
        require(latest_run["run_attempt"] == run_info["run_attempt"]
                and latest_run["status"] == "completed" and latest_run["conclusion"] == "success",
                "照合中に Actions の試行が変わった")
        evidence["result"] = "PASS"
    except VerificationError as error:
        evidence["reason"] = str(error)
    except (KeyError, TypeError, ValueError, UnicodeError):
        evidence["reason"] = "GitHub または AWS の応答形式が想定と異なる"
    evidence["checked_at_jst"] = datetime.now(timezone(timedelta(hours=9))).isoformat(timespec="seconds")
    return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("team", choices=(*TEAMS, "all"))
    parser.add_argument("--expected-count", type=int, nargs=3, default=(1, 1, 1),
                        metavar=("API", "WEB", "WORKER"), help="承認済み要求台数（既定値は各1台）")
    args = parser.parse_args()
    if any(count < 1 for count in args.expected_count):
        parser.error("--expected-count は正の整数を指定してください")
    if args.team == "all" and tuple(args.expected_count) != (1, 1, 1):
        parser.error("台数が既定値と異なるときは、チームを指定してください")
    expected_counts = dict(zip(SERVICES, args.expected_count))
    try:
        targets = load_targets()
    except (VerificationError, ValueError) as error:
        parser.exit(2, f"環境対応表の検査に失敗: {error}\n")
    program_files = Path(os.environ.get("ProgramFiles", "C:/Program Files"))
    local_appdata = Path(os.environ.get("LOCALAPPDATA", "C:/"))
    aws_bin = executable("aws", (local_appdata / "Programs/Amazon/AWSCLIV2/aws.exe",
                                 program_files / "Amazon/AWSCLIV2/aws.exe"))
    gh_bin = executable("gh", (program_files / "GitHub CLI/gh.exe",))
    teams = TEAMS if args.team == "all" else (args.team,)
    with ThreadPoolExecutor(max_workers=len(teams)) as pool:
        checks = [pool.submit(verify, team, targets[team], targets["ops"][0],
                              gh_bin, aws_bin, expected_counts) for team in teams]
        results = [check.result() for check in checks]
    print(json.dumps(results, ensure_ascii=True, indent=2))
    return 0 if all(item["result"] == "PASS" for item in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
