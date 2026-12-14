"""第3回 AI ハッカソンの AWS 設定を読み取り、日付別の Markdown と JSON を保存する。"""

import argparse
import configparser
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from importlib import import_module
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


SCRIPT_FOLDER = Path(__file__).resolve().parent
SUPPORT_FOLDER = SCRIPT_FOLDER / "_inventory"
sys.dont_write_bytecode = True
if SUPPORT_FOLDER.is_dir():
    sys.path.insert(0, str(SUPPORT_FOLDER))

from inventory_model import Probe
from inventory_report import ProgressReport, scrub_text
from report_recovery import recover_report
from readiness_model import (
    AXES,
    COMPLETE,
    Check,
    Evidence,
    EvidenceStatus,
    evidence_status,
)
from source_compare import discover, record_repositories
from cli_evidence import run_probe
from account_preflight import discover_mapping, list_profiles, prepare_profiles


JST = timezone(timedelta(hours=9), "JST")
WEEKDAYS = "月火水木金土日"
REGION = "ap-northeast-1"
LABELS = ("master", *(f"team{number}" for number in range(1, 7)))
RETRY_CODES = {
    "Timeout",
    "ConnectionError",
    "Throttling",
    "ThrottlingException",
    "TooManyRequestsException",
    "RequestLimitExceeded",
    "ServiceUnavailable",
}
TEMP_NOTE = "既存の IAM Identity Center セッションを使用しました。"


@dataclass(frozen=True)
class Target:
    label: str
    profile: str
    region: str = REGION
    account: str | None = None


@dataclass
class Response:
    outcome: str
    code: str = ""
    data: object = None
    message: str = ""
    attempts: int = 1
    scp: bool = False
    checked: str = ""
    evidence_status: EvidenceStatus | None = None
    account: str = ""
    item_count: int | None = None
    page_count: int | None = None
    limited: bool = False
    continuation: bool = False
    partial_failure: bool = False


@dataclass
class Snapshot:
    started: datetime
    targets: list[Target] = field(default_factory=list)
    checks: dict[str, Response] = field(default_factory=dict)
    operations: dict[str, dict[str, tuple[Probe, Response]]] = field(
        default_factory=dict
    )
    notes: list[str] = field(default_factory=list)
    version: str = "未取得"
    finished: datetime | None = None
    account_notes: str = TEMP_NOTE
    context: object = None
    preflight: dict = field(default_factory=dict)
    readiness: list[Check] = field(default_factory=list)
    failed_catalogs: set = field(default_factory=set)
    planning_errors: set = field(default_factory=set)
    sample: bool = False
    interrupted: bool = False


class CollectionInterrupted(KeyboardInterrupt):
    def __init__(self, result):
        super().__init__(result)
        self.result = result


def now():
    return datetime.now(JST)


def make_environment():
    return os.environ | {
        "AWS_PAGER": "",
        "AWS_CLI_AUTO_PROMPT": "off",
        "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS": "true",
        "AWS_RETRY_MODE": "standard",
        "AWS_MAX_ATTEMPTS": "2",
        "AWS_CLI_FILE_ENCODING": "UTF-8",
        "PYTHONUTF8": "1",
    }


def locate_aws():
    executable = shutil.which("aws")
    if executable:
        return executable
    paths = [
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs/Amazon/AWSCLIV2/aws.exe",
        Path(os.environ.get("ProgramFiles", "")) / "Amazon/AWSCLIV2/aws.exe",
    ]
    return next((str(path) for path in paths if path.is_file()), None)


def invoke(executable, target, probe, environment):
    return run_probe(
        executable, target, probe, environment, Response, now, RETRY_CODES, time.sleep
    )


def probe_batch(jobs, executable, environment, workers, apply_response):
    if not jobs:
        return
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(invoke, executable, target, probe, environment): (target, probe)
            for target, probe in jobs
        }
        for index, future in enumerate(as_completed(futures), 1):
            target, probe = futures[future]
            try:
                response = future.result()
            except Exception:
                response = Response(
                    "error",
                    "ProbeExecutionError",
                    message="照会の実行中にエラーが発生しました。",
                    checked=now().isoformat(timespec="seconds"),
                )
            apply_response(target, probe, response)
            if len(futures) >= 20 and (index % 25 == 0 or index == len(futures)):
                print(f"  {index}/{len(futures)} 件の応答を記録しました。", flush=True)


def verify_accounts(snapshot, executable, environment, workers, *, checkpoint=None):
    jobs = [
        (
            target,
            Probe(
                "identity",
                "事前確認",
                "アカウント照合",
                "sts get-caller-identity",
                region=target.region,
                query="{Account:Account}",
            ),
        )
        for target in snapshot.targets
    ]

    def register(target, probe, response):
        if evidence_status(response) == EvidenceStatus.OK:
            account = (
                response.data.get("Account")
                if isinstance(response.data, dict)
                else None
            )
            if not target.account:
                response = Response(
                    "error",
                    "ExpectedAccountMissing",
                    message="比較用のアカウント ID が取得できませんでした。",
                    checked=response.checked,
                )
            elif account != target.account:
                response = Response(
                    "error",
                    "AccountMismatch",
                    message="STS の接続先がプロジェクトの対応表と一致しません。",
                    checked=response.checked,
                )
            else:
                response.data = {"verified": True}
        response.account = target.label
        snapshot.checks[target.label] = response
        if checkpoint is not None:
            checkpoint()
        result = "照合済み" if response.outcome == "ok" else response.code
        print(f"  {target.label} ({target.profile}) {result}", flush=True)

    probe_batch(jobs, executable, environment, workers, register)
    return [
        target
        for target in snapshot.targets
        if evidence_status(snapshot.checks[target.label]) == EvidenceStatus.OK
    ]


READINESS_MODULES = ("deployment", "scenario", "participant", "platform_details")
MODULE_AXES = {"runtime_settings": "deployment", "platform_details": "participant"}
CATALOGS = ("master", "team", "regions", *READINESS_MODULES, "runtime_settings")


def load_catalogs(snapshot):
    catalogs = {}
    for name in CATALOGS:
        try:
            catalogs[name] = import_module(name)
        except Exception as error:
            snapshot.failed_catalogs.add(name)
            snapshot.notes.append(
                f"照会定義 {name} の読み込みエラー。{type(error).__name__}"
            )
    return catalogs


def collect(
    snapshot,
    executable,
    environment,
    workers,
    catalogs=None,
    *,
    verified=None,
    checkpoint=None,
):
    if verified is None:
        verified = verify_accounts(
            snapshot, executable, environment, workers, checkpoint=checkpoint
        )
    catalogs = load_catalogs(snapshot) if catalogs is None else catalogs
    context = snapshot.context
    if context is not None:
        context.account_ids = {target.label: target.account for target in verified}
        context.regions = {target.label: target.region for target in verified}
        config = configparser.ConfigParser(interpolation=None)
        try:
            config.read(
                environment.get(
                    "AWS_CONFIG_FILE", str(Path.home() / ".aws" / "config")
                ),
                encoding="utf-8-sig",
            )
            master = next(
                (target.profile for target in verified if target.label == "master"),
                None,
            )
            if master:
                section = "default" if master == "default" else f"profile {master}"
                session = config.get(section, "sso_session", fallback="")
                context.sso_region = config.get(
                    f"sso-session {session}",
                    "sso_region",
                    fallback=config.get(section, "sso_region", fallback=REGION),
                )
        except (OSError, configparser.Error, UnicodeError):
            snapshot.notes.append(
                "Identity Center のホームリージョンを設定から確認できませんでした。"
            )

    planned = {}
    blocked = {}

    def register(target, probe, response):
        response.account = target.label
        snapshot.operations.setdefault(target.label, {})[probe.key] = (probe, response)
        if checkpoint is not None:
            checkpoint()

    def plan(expand):
        jobs = []
        for target in verified:
            rows = snapshot.operations.get(target.label, {})
            known = {
                key: response.data
                for key, (_, response) in rows.items()
                if evidence_status(response) in COMPLETE and response.data is not None
            }
            master_account = target.label == "master"
            names = (
                "master" if master_account else "team",
                "regions",
                *READINESS_MODULES,
            )
            for name in names:
                if name not in catalogs or (
                    name in READINESS_MODULES and context is None
                ):
                    continue
                catalog = catalogs[name]
                args = [known] if expand else []
                if name == "regions":
                    args.append(master_account)
                if name in READINESS_MODULES:
                    args.extend((target.label, context))
                emitted = set()
                try:
                    method = catalog.expand if expand else catalog.base
                    for probe in method(*args):
                        key = (target.label, probe.key)
                        if key in planned:
                            previous, owner = planned[key]

                            def signature(item):
                                return (
                                    item.arguments,
                                    item.region,
                                    item.query,
                                    item.dependencies,
                                    item.empty_codes,
                                    item.not_configured_codes,
                                )

                            if (
                                owner == name
                                and expand
                                and key not in emitted
                                and signature(previous) == signature(probe)
                            ):
                                emitted.add(key)
                                continue
                            tag = (target.label, name, "DuplicateProbeKey", probe.key)
                            if tag not in snapshot.planning_errors:
                                snapshot.notes.append(
                                    f"{target.label} / {name} Probe キー重複 {probe.key}"
                                )
                                snapshot.planning_errors.add(tag)
                            continue
                        emitted.add(key)
                        planned[key] = (probe, name)
                        blocked[key] = (target, probe, name in READINESS_MODULES)
                except Exception as error:
                    tag = (target.label, name, type(error).__name__, "")
                    if tag not in snapshot.planning_errors:
                        snapshot.planning_errors.add(tag)
                        snapshot.notes.append(
                            f"{target.label} の {name} で照会の組み立てに失敗しました。{type(error).__name__}"
                        )
        # Explicit dependencies refer to the discovery evidence used to construct the probe.
        # A complete empty list is eligible because exact-name probes can still be useful.
        for key, (target, probe, enforce) in tuple(blocked.items()):
            rows = snapshot.operations.get(target.label, {})
            if enforce and any(
                dep not in rows or evidence_status(rows[dep][1]) not in COMPLETE
                for dep in probe.dependencies
            ):
                continue
            jobs.append((target, probe))
            del blocked[key]
        return jobs

    jobs = plan(False)
    wave = 1
    while jobs:
        print(f"AWS CLI 照会 {wave} 回目（{len(jobs)} 件）", flush=True)
        probe_batch(jobs, executable, environment, workers, register)
        wave += 1
        jobs = plan(True)
    for target, probe, _ in blocked.values():
        register(
            target,
            probe,
            Response(
                "blocked",
                "DependencyUnavailable",
                evidence_status=EvidenceStatus.NOT_QUERIED,
            ),
        )


def build_readiness(snapshot, catalogs):
    context = snapshot.context
    if context is None:
        for label in LABELS:
            for axis, title in AXES.items():
                snapshot.readiness.append(
                    Check(
                        f"{axis}.source",
                        axis,
                        label,
                        title,
                        reason="運営ソースから判定の期待値を確定できませんでした。",
                    )
                )
        return
    context.operations_by_account = snapshot.operations
    master_rows = snapshot.operations.get("master", {})
    for label in LABELS:
        rows = snapshot.operations.get(label, {})
        response = snapshot.checks.get(label)
        identity = Evidence(
            "identity",
            evidence_status(response),
            ("sts", "get-caller-identity"),
            response.checked if response else "",
            response.code if response else "",
            label,
        )
        for axis, title in AXES.items():
            if identity.status != EvidenceStatus.OK:
                snapshot.readiness.append(
                    Check(
                        f"{axis}.identity",
                        axis,
                        label,
                        "接続先アカウントの照合",
                        True,
                        None,
                        (identity,),
                        reason="AWS の接続先を照合できませんでした。",
                        action="記録された照合エラーを確認してください。",
                    )
                )
            if (
                axis not in catalogs
                or ("master" if label == "master" else "team") not in catalogs
            ):
                snapshot.readiness.append(
                    Check(
                        f"{axis}.catalog",
                        axis,
                        label,
                        title,
                        reason="必須の照会定義を読み込めませんでした。",
                    )
                )
            if any(
                lab == label
                and MODULE_AXES.get(catalog, catalog)
                in {axis, "regions", "master" if label == "master" else "team"}
                for lab, catalog, _, _ in snapshot.planning_errors
            ):
                snapshot.readiness.append(
                    Check(
                        f"{axis}.planning",
                        axis,
                        label,
                        "照会計画の整合性",
                        reason="照会の組み立てエラーまたは重複があります。実行時の記録を参照してください。",
                    )
                )
        for name in (*READINESS_MODULES, "runtime_settings"):
            axis = MODULE_AXES.get(name, name)
            if name not in catalogs:
                if name in MODULE_AXES:
                    snapshot.readiness.append(
                        Check(
                            f"{name}.catalog",
                            axis,
                            label,
                            AXES[axis],
                            reason="照会定義を読み込めませんでした。",
                        )
                    )
                continue
            applicable_rows = (master_rows | rows) if name == "participant" else rows
            try:
                snapshot.readiness.extend(
                    catalogs[name].checks(label, applicable_rows, context)
                )
            except Exception as error:
                snapshot.notes.append(
                    f"{label} の {name} の判定に失敗しました。{type(error).__name__}"
                )
                snapshot.readiness.append(
                    Check(
                        f"{name}.evaluation",
                        axis,
                        label,
                        AXES[axis],
                        reason="判定の処理に失敗しました。実行時の記録を参照してください。",
                    )
                )
    covered = {
        (check.account, check.axis) for check in snapshot.readiness if check.required
    }
    for label in LABELS:
        for axis, title in AXES.items():
            if (label, axis) not in covered:
                snapshot.readiness.append(
                    Check(
                        f"{axis}.coverage",
                        axis,
                        label,
                        title,
                        reason="対象の必須判定を構成できませんでした。",
                    )
                )


def get_version(executable, environment, notes):
    try:
        result = subprocess.run(
            [executable, "--version"],
            env=environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        if result.returncode == 0:
            return (result.stdout or result.stderr).strip()
        notes.append("AWS CLI のバージョンを取得できませんでした。")
    except (OSError, subprocess.SubprocessError) as error:
        notes.append(f"AWS CLI バージョン取得時のエラー。{type(error).__name__}")
    return "未取得"


def prepare_aws(
    snapshot,
    aws_executable,
    mapping_path,
    temporary,
    source_roots,
    workers,
    *,
    checkpoint=None,
):
    environment = make_environment()
    config_file = environment.get("AWS_CONFIG_FILE")
    roots = (*getattr(snapshot.context, "mapping_candidates", ()), *source_roots)
    resolution = discover_mapping(
        SCRIPT_FOLDER, mapping_path, roots=roots, temporary=temporary
    )
    preflight = snapshot.preflight["aws"] = {
        "mapping": {
            "status": resolution.status,
            "message": resolution.message,
            "path": str(resolution.path) if resolution.path else None,
            "sources": [str(path) for path in resolution.sources],
        },
    }
    if checkpoint is not None:
        checkpoint()
    if aws_executable is None:
        snapshot.notes.append("AWS CLI v2 を見つけられませんでした。")
        preflight["configured"] = {
            "status": "NOT_QUERIED",
            "code": "AwsCliMissing",
            "profiles": [],
        }
        for label in LABELS:
            snapshot.checks[label] = Response(
                "blocked",
                "AwsCliMissing",
                account=label,
                evidence_status=EvidenceStatus.NOT_QUERIED,
            )
            if checkpoint is not None:
                checkpoint()
        return [], environment

    preflight["configured"] = list_profiles(aws_executable, environment)
    if checkpoint is not None:
        checkpoint()
    prepared = prepare_profiles(
        resolution,
        temporary,
        environment,
        configured_names=preflight["configured"].get("profiles", ()),
    )
    environment = prepared.environment
    preflight["effective"] = (
        list_profiles(aws_executable, environment)
        if environment.get("AWS_CONFIG_FILE") != config_file
        else preflight["configured"]
    )
    preflight["derived"] = list(prepared.derived)
    preflight["ops_profile"] = prepared.ops_profile
    preflight["target_profiles"] = {
        label: target.profile
        for label, target in prepared.profiles.items()
        if label in LABELS
    }
    snapshot.notes.extend(prepared.notes)
    if prepared.derived:
        snapshot.account_notes += (
            " 不足分は運営 SSO 設定から実行中の一時設定に作成しました。"
        )
    if checkpoint is not None:
        checkpoint()
    for label in LABELS:
        target = prepared.profiles.get(label)
        if label in prepared.issues or not target:
            code, message = prepared.issues.get(
                label, ("AccountMappingMissing", resolution.message)
            )
            snapshot.checks[label] = Response(
                "error",
                code,
                message=message,
                account=label,
                evidence_status=EvidenceStatus.AUTH_ERROR,
            )
            if checkpoint is not None:
                checkpoint()
        else:
            snapshot.targets.append(
                Target(label, target.profile, target.region, target.account)
            )
    snapshot.version = get_version(aws_executable, environment, snapshot.notes)
    if checkpoint is not None:
        checkpoint()
    print("AWS 接続先を STS で照合しています。", flush=True)
    return verify_accounts(
        snapshot, aws_executable, environment, workers, checkpoint=checkpoint
    ), environment


def collect_snapshot(
    snapshot,
    catalogs,
    mapping_path,
    temporary,
    workers,
    skip_github,
    source_roots,
    operator_path,
    *,
    checkpoint,
):
    def checkpoint_github():
        snapshot.preflight["github"] = snapshot.context.github.get("_preflight", {})
        checkpoint()

    aws_executable = locate_aws()
    try:
        snapshot.context = discover(
            SCRIPT_FOLDER,
            mapping_path,
            snapshot.started,
            temporary=temporary,
            source_roots=source_roots,
            operator_path=operator_path,
            verify_remote=not skip_github,
        )
        checkpoint()
        record_repositories(snapshot.context, SCRIPT_FOLDER)
    except Exception as error:
        snapshot.notes.append(f"運営ソースの探索に失敗しました。{type(error).__name__}")
    checkpoint()

    verified, environment = [], make_environment()
    try:
        verified, environment = prepare_aws(
            snapshot,
            aws_executable,
            mapping_path,
            temporary,
            source_roots,
            workers,
            checkpoint=checkpoint,
        )
    except Exception as error:
        snapshot.notes.append(f"AWS の事前確認に失敗しました。{type(error).__name__}")
        checkpoint()

    github_session = None
    try:
        if (
            "participant" in catalogs
            and not skip_github
            and snapshot.context is not None
        ):
            print(
                "GitHub CLI 認証、Private リポジトリへのアクセス、main と Actions を確認しています。",
                flush=True,
            )
            try:
                participant = catalogs["participant"]
                github_session = participant.github_preflight(snapshot.context)
                snapshot.context.github = participant.collect_github(
                    snapshot.context,
                    prepared=github_session,
                    checkpoint=checkpoint_github,
                )
                snapshot.preflight["github"] = snapshot.context.github.get(
                    "_preflight", {}
                )
            except Exception as error:
                snapshot.notes.append(
                    f"GitHub メタデータの取得に失敗しました。{type(error).__name__}"
                )
                snapshot.preflight["github"] = {
                    "status": "API_ERROR",
                    "code": type(error).__name__,
                }
                checkpoint()
        elif skip_github:
            snapshot.notes.append(
                "指定により GitHub リモートの読み取りを省略しました。"
            )
            snapshot.preflight["github"] = {
                "status": "NOT_QUERIED",
                "code": "SkippedByOption",
            }
            checkpoint()
        if aws_executable is not None and verified:
            collect(
                snapshot,
                aws_executable,
                environment,
                workers,
                catalogs,
                verified=verified,
                checkpoint=checkpoint,
            )
        if (
            github_session is not None
            and github_session[0]
            and snapshot.preflight.get("github", {}).get("status") == "OK"
        ):
            print(
                "AWS 照会中に GitHub main が更新されていないことを再確認しています。",
                flush=True,
            )
            try:
                participant.recheck_heads(
                    snapshot.context,
                    prepared=github_session,
                    checkpoint=checkpoint_github,
                )
            except Exception as error:
                snapshot.notes.append(
                    f"GitHub main の再照合に失敗しました。{type(error).__name__}"
                )
                for label in LABELS[1:]:
                    snapshot.context.github.get(label, {}).update(
                        status="PARTIAL",
                        runs_status="PARTIAL",
                        exact_runs_status="PARTIAL",
                        reason="GH_RECHECK_FAILED",
                    )
                snapshot.context.github.setdefault("_preflight", {})[
                    "recheck_status"
                ] = "PARTIAL"
                checkpoint_github()
    except Exception as error:
        snapshot.notes.append(f"収集中に {type(error).__name__} が発生しました。")
        checkpoint()
        raise


def collection_workspace(stack, snapshot):
    local_app_data = os.environ.get("LOCALAPPDATA")
    directories = (None, local_app_data) if local_app_data else (None,)
    for directory in directories:
        try:
            workspace = stack.enter_context(tempfile.TemporaryDirectory(
                prefix="travel-pulse-aws-", dir=directory, ignore_cleanup_errors=True,
            ))
            return Path(workspace)
        except OSError:
            continue
    snapshot.notes.append(
        "収集用の一時作業領域を作成できませんでした。一時領域が不要な照会を続けます。"
    )
    return None


def run(
    output_dir,
    mapping_path=None,
    workers=12,
    skip_github=False,
    *,
    source_roots=(),
    operator_path=None,
):
    snapshot = Snapshot(now())
    stamp = snapshot.started
    filename = f"{stamp:%Y%m%d}({WEEKDAYS[stamp.weekday()]}) {stamp:%H%M%S}.md"
    reporter = ProgressReport(Path(output_dir) / filename, snapshot, LABELS, reserve=True)

    def checkpoint():
        try:
            reporter.checkpoint()
        except Exception as error:
            try:
                print(
                    "チェックポイント処理で予期しないエラーが発生しました。"
                    "取得結果をメモリに保持して収集を継続します。"
                    f"{type(error).__name__} {scrub_text(str(error), {})}",
                    file=sys.stderr,
                    flush=True,
                )
            except Exception:
                pass

    catalogs = {}
    try:
        checkpoint()
        with ExitStack() as stack:
            temporary = collection_workspace(stack, snapshot)
            try:
                catalogs = load_catalogs(snapshot)
                collect_snapshot(
                    snapshot,
                    catalogs,
                    mapping_path,
                    temporary,
                    workers,
                    skip_github,
                    source_roots,
                    operator_path,
                    checkpoint=checkpoint,
                )
            except KeyboardInterrupt:
                snapshot.interrupted = True

            build_readiness(snapshot, catalogs)
            if not snapshot.interrupted:
                snapshot.finished = now()
                checkpoint()
                return reporter.finish()
    except KeyboardInterrupt:
        snapshot.interrupted = True

    snapshot.notes.append("取得は中断されました。レポートは中断時点の部分取得です。")
    snapshot.finished = now()
    raise CollectionInterrupted(reporter.finish())


def print_save_result(result, *, interrupted=False):
    status = "収集完了"
    if interrupted:
        status = "取得を中断しました。部分レポート"
    if result.primary_saved:
        status += "・指定先保存完了"
    elif result.exit_code == 2:
        status += "・一時領域への保存完了"
    else:
        status += "・最新データの永続化未完了"
    stream = sys.stderr if interrupted or result.exit_code else sys.stdout
    print(status, file=stream, flush=True)
    if result.paths:
        label = "保存済みファイル" if result.exit_code == 3 else "保存先"
        print(f"{label} {' / '.join(map(str, result.paths))}", file=stream, flush=True)
    if result.recovery_path is not None:
        label = (
            "保存済みチェックポイント（以前の時点または部分取得の可能性あり）"
            if result.exit_code == 3 else "復旧用チェックポイント"
        )
        print(f"{label} {result.recovery_path}", file=stream, flush=True)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__, exit_on_error=False)
    parser.add_argument("--output-dir", type=Path, help="保存先。収集時の既定値は aws.py と同じ場所")
    parser.add_argument(
        "--recover-report", type=Path, metavar="CHECKPOINT",
        help="AWS・GitHub に接続せず、保存済みレポートを復旧する",
    )
    parser.add_argument("--mapping", type=Path, help="正式な ops/envs.conf を明示する")
    parser.add_argument(
        "--source-root",
        type=Path,
        action="append",
        default=[],
        help="運営ソースの追加探索先。複数指定可能",
    )
    parser.add_argument(
        "--operator-repository", type=Path, help="運営リポジトリを明示する"
    )
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--no-pause", action="store_true")
    parser.add_argument("--skip-github", action="store_true")
    try:
        try:
            args = parser.parse_args()
        except SystemExit as error:
            return 1 if error.code else 0

        if args.recover_report is not None:
            try:
                markdown, json_path = recover_report(args.recover_report, args.output_dir)
            except (OSError, ValueError) as error:
                print(f"レポートの復旧に失敗しました。{error}", file=sys.stderr, flush=True)
                return 1
            print(f"レポートの復旧先 {markdown} / {json_path}", flush=True)
            return 0

        result = run(
            args.output_dir if args.output_dir is not None else SCRIPT_FOLDER,
            args.mapping,
            workers=max(1, min(16, args.workers)),
            skip_github=args.skip_github,
            source_roots=args.source_root,
            operator_path=args.operator_repository,
        )
        print_save_result(result)
        return result.exit_code
    except CollectionInterrupted as error:
        print_save_result(error.result, interrupted=True)
        return 130
    except argparse.ArgumentError as error:
        print(f"引数エラー。{error}", file=sys.stderr, flush=True)
        return 1
    except Exception as error:
        print(
            f"収集を完了できませんでした（{type(error).__name__}）。"
            f"{scrub_text(str(error), {})}",
            file=sys.stderr,
            flush=True,
        )
        return 1
    except KeyboardInterrupt:
        print("終了操作を受け付けました。", file=sys.stderr, flush=True)
        return 130
    finally:
        if "--no-pause" not in sys.argv and sys.stdin.isatty():
            try:
                input("Enter キーで閉じます。")
            except (EOFError, KeyboardInterrupt):
                pass


if __name__ == "__main__":
    raise SystemExit(main())
