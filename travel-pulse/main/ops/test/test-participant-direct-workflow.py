#!/usr/bin/env python3
"""AWS と Docker をモックして、配布用ワークフローの ECS 更新を実行する。"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

WORKFLOW = Path(__file__).resolve().parents[1] / "participant/template/.github/workflows/deploy.yml"
ACCOUNT = "123456789012"
APP = "tp-team1"
ROLE = f"arn:aws:iam::{ACCOUNT}:role/{APP}-ecs-task"
EXECUTION = f"arn:aws:iam::{ACCOUNT}:role/participant-team1-execution"
SERVICES = {"api": 2, "web": 1, "worker": 1}
RUN_TAG = "ParticipantDeployRunNumber"
DIGESTS = {"api": "sha256:" + "1" * 64, "web": "sha256:" + "2" * 64}


def task_arn(service, revision):
    return f"arn:aws:ecs:ap-northeast-1:{ACCOUNT}:task-definition/{APP}-{service}:{revision}"


def baseline(service):
    containers = [
        {"name": service, "image": "original", "command": ["start"], "essential": True,
         "secrets": [{"name": "DB", "valueFrom": "mock-secret-reference"}]},
        *([{"name": "proxy", "image": "existing-sidecar", "essential": False}] if service != "web" else []),
    ]
    definition = {
        "family": f"{APP}-{service}", "status": "ACTIVE", "networkMode": "awsvpc",
        "requiresCompatibilities": ["FARGATE"], "cpu": "256", "memory": "512",
        "taskDefinitionArn": task_arn(service, 1),
        "executionRoleArn": f"arn:aws:iam::{ACCOUNT}:role/{APP}-ecs-execution",
        "containerDefinitions": containers,
    }
    if service != "web":
        definition["taskRoleArn"] = ROLE
    return definition


def mock_command(tool, args):
    path = Path(os.environ["WORKFLOW_MOCK_STATE"])
    state = json.loads(path.read_text())
    if tool == "docker":
        if args[0] == "login":
            assert sys.stdin.read().strip() == "mock"
        if args[0] == "push":
            state["pushed"].append(args[-1])
            path.write_text(json.dumps(state))
        return

    group, api, *options = args

    def option(name):
        return options[options.index(name) + 1]

    data = None
    changed = False
    if (group, api) == ("sts", "get-caller-identity"):
        print(ACCOUNT)
    elif (group, api) == ("ecr", "get-login-password"):
        print("mock")
    elif (group, api) == ("ecr", "describe-images"):
        print(DIGESTS[option("--repository-name").split("/")[-1]])
    elif api == "wait":
        if state["mode"] == "circuit-breaker" and state["active"]["web"] == 2:
            state["active"]["web"] = 1
            changed = True
        if state["mode"] == "rollout-lag" and state["active"]["worker"] == 2:
            state["lagging_worker_reads"] = 1
            changed = True
    elif api == "describe-services":
        service = option("--services")
        arn = task_arn(service, state["active"][service])
        count = SERVICES[service]
        rollout_state = "COMPLETED"
        if service == "worker" and state.get("lagging_worker_reads"):
            rollout_state = "IN_PROGRESS"
            state["lagging_worker_reads"] -= 1
            changed = True
        data = {
            "status": "ACTIVE", "taskDefinition": arn, "desiredCount": count,
            "runningCount": count, "pendingCount": 0, "deploymentController": {"type": "ECS"},
            "deploymentConfiguration": {"deploymentCircuitBreaker": {"enable": True, "rollback": True}},
            "deployments": [{"taskDefinition": arn, "rolloutState": rollout_state}],
        }
    elif api == "describe-task-definition":
        service = option("--task-definition").rsplit("-", 1)[1].split(":")[0]
        assert option("--include") == "TAGS"
        data = {
            "taskDefinition": baseline(service),
            "tags": [{"key": "Project", "value": "TravelPulse"}, {"key": RUN_TAG, "value": "16"}],
        }
    elif api == "register-task-definition":
        uri = option("--cli-input-json")
        payload = Path(uri.removeprefix("file://"))
        if os.name == "nt":
            # Git Bash reports mktemp's Windows directory using its /tmp mount.
            payload = path.parent / payload.parent.name / payload.name
        definition = json.loads(payload.read_text())
        service = definition["family"].rsplit("-", 1)[1]
        state["registered"][service] = definition
        changed = True
        print(task_arn(service, 2))
    elif api == "update-service":
        assert len(options) == 10 and set(options[::2]) == {
            "--cluster", "--service", "--task-definition", "--query", "--output",
        }, "通常更新とロールバックはネットワーク指定を送らない"
        service = option("--service")
        revision = int(option("--task-definition").rsplit(":", 1)[1])
        if state["mode"] == "partial-failure" and service == "web" and revision == 2:
            raise SystemExit(27)
        state["active"][service] = revision
        changed = True
        print(service)
    elif api == "list-tasks":
        service = option("--service-name")
        data = {"taskArns": [f"{service}-{index}" for index in range(SERVICES[service])]}
    elif api == "describe-tasks":
        task_ids = options[options.index("--tasks") + 1:options.index("--output")]
        service = task_ids[0].split("-")[0]
        digest = DIGESTS["api" if service == "worker" else service]
        if state["mode"] == "digest-mismatch" and service == "worker":
            digest = DIGESTS["web"]
        data = {"failures": [], "tasks": [
            {"taskDefinitionArn": task_arn(service, state["active"][service]), "lastStatus": "RUNNING",
             "healthStatus": "UNKNOWN", "containers": [
                 {"name": service, "lastStatus": "RUNNING", "imageDigest": digest},
             ]}
            for _ in task_ids
        ]}
    else:
        raise AssertionError(f"unexpected AWS command: {args}")

    if data is not None:
        print(json.dumps(data))
    if changed:
        path.write_text(json.dumps(state))


class DeployTest(unittest.TestCase):
    def run_scenario(self, mode):
        workflow = WORKFLOW.read_text(encoding="utf-8")
        run_block = workflow.rsplit("\n        run: |\n", 1)[1]
        script = textwrap.dedent(run_block)
        bash = shutil.which("bash")
        if os.name == "nt":
            git_bash = Path(os.environ["ProgramFiles"]) / "Git/bin/bash.exe"
            if git_bash.is_file():
                bash = git_bash
        self.assertIsNotNone(bash, "bash is required")
        self.assertIsNotNone(shutil.which("jq"), "jq is required")

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / "state.json"
            summary = root / "summary.md"
            state.write_text(json.dumps({
                "mode": mode, "active": dict.fromkeys(SERVICES, 1), "pushed": [], "registered": {},
            }))
            setup = root / "mock.sh"
            setup.write_text(
                'aws() { "$MOCK_PYTHON" "$MOCK_SCRIPT" aws "$@"; }\n'
                'docker() { "$MOCK_PYTHON" "$MOCK_SCRIPT" docker "$@"; }\n'
                'sleep() { :; }\n',
                encoding="utf-8", newline="\n",
            )
            shell = root / "deploy.sh"
            shell.write_text(script, encoding="utf-8", newline="\n")
            env = dict(
                os.environ, APP=APP, ACCOUNT=ACCOUNT, AWS_REGION="ap-northeast-1",
                REPO_PREFIX="participant-team1", EXEC_ROLE=EXECUTION,
                GITHUB_RUN_NUMBER="15" if mode == "stale" else "17",
                GITHUB_RUN_ID="200", GITHUB_RUN_ATTEMPT="2", BUILD_ATTEMPT="1", GITHUB_SHA="a" * 40,
                GITHUB_STEP_SUMMARY=summary.as_posix(), BASH_ENV=setup.as_posix(),
                WORKFLOW_MOCK_STATE=state.as_posix(), MOCK_SCRIPT=Path(__file__).resolve().as_posix(),
                MOCK_PYTHON=Path(sys.executable).as_posix(), TMPDIR=root.as_posix(),
                MSYS2_ARG_CONV_EXCL="file://",
            )
            completed = subprocess.run(
                [bash, shell.as_posix()], cwd=root, env=env, capture_output=True,
                encoding="utf-8", errors="replace", timeout=120,
            )
            return completed, json.loads(state.read_text()), summary.read_text(encoding="utf-8")

    def test_updates_three_services_and_preserves_definitions(self):
        result, state, summary = self.run_scenario("success")
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(dict.fromkeys(SERVICES, 2), state["active"])
        self.assertEqual(2, len(state["pushed"]))
        for image, target in zip(("api", "web"), state["pushed"]):
            self.assertRegex(target, rf"/{image}:git-a{{40}}-200-2$")
        for service, definition in state["registered"].items():
            expected = baseline(service)
            del expected["status"], expected["taskDefinitionArn"]
            expected["executionRoleArn"] = EXECUTION
            expected["tags"] = [{"key": "Project", "value": "TravelPulse"}, {"key": RUN_TAG, "value": "17"}]
            digest = DIGESTS["web" if service == "web" else "api"]
            repository = "web" if service == "web" else "api"
            expected["containerDefinitions"][0]["image"] = (
                f"{ACCOUNT}.dkr.ecr.ap-northeast-1.amazonaws.com/participant-team1/{repository}@{digest}"
            )
            self.assertEqual(expected, definition)
        self.assertIn("稼働確認 api: 2 タスク", summary)
        self.assertIn("ビルド試行: 1", summary)

    def test_waiter_can_pass_before_rollout_is_complete(self):
        result, state, summary = self.run_scenario("rollout-lag")
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(0, state["lagging_worker_reads"])
        self.assertEqual(dict.fromkeys(SERVICES, 2), state["active"])
        self.assertIn("ECR のダイジェストと ECS の稼働タスクが一致", summary)

    def test_failed_or_reverted_deployment_restores_every_service(self):
        for mode in ("partial-failure", "circuit-breaker", "digest-mismatch"):
            with self.subTest(mode=mode):
                result, state, summary = self.run_scenario(mode)
                self.assertNotEqual(0, result.returncode)
                self.assertEqual(dict.fromkeys(SERVICES, 1), state["active"], result.stderr)
                self.assertIn("3サービスが安定しました", summary, result.stderr)

    def test_stale_run_writes_neither_images_nor_definitions(self):
        result, state, summary = self.run_scenario("stale")
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual([], state["pushed"])
        self.assertEqual({}, state["registered"])
        self.assertEqual(dict.fromkeys(SERVICES, 1), state["active"])
        self.assertIn("新しい実行が反映済み", summary)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] in ("aws", "docker"):
        mock_command(sys.argv[1], sys.argv[2:])
    else:
        unittest.main(verbosity=2)
