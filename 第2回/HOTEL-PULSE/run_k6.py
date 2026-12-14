# -*- coding: utf-8 -*-
"""Run and score the fixed-time booking contest from k6 evidence."""

import argparse
import csv
import errno
import ipaddress
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import uuid
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from urllib.parse import unquote, urlsplit, urlunsplit

BOOKING_VUS = 10
BOOKING_SEND_DURATION_MS = 10_000
BOOKING_ACCEPT_DEADLINE_MS = 20_000
BOOKING_COMMIT_TIMEOUT_MS = 100
BOOKING_PRICE_JPY = 10_000
K6_INSPECT_TIMEOUT_SECONDS = 15
K6_PROCESS_TIMEOUT_SECONDS = 60

# チーム単位の最低計測サイクル。送信10秒、残存リクエスト受付10秒、回復10秒。
MIN_GROUP_CYCLE_SECONDS = 30

# 計測処理完了後に確保する最低リカバリー時間。
RECOVERY_SECONDS = 10

ROOT = Path(__file__).resolve().parent
SCENARIO = ROOT / "booking_scenario.js"
SETTING_FILE = ROOT / "setting.tsv"
RESULT_FILE = ROOT / "result.tsv"
LOG_FILE = ROOT / "scenario.log"
RESULTS_DIR = ROOT / "results"
SETTING_FIELDS = ("site_url", "group_name", "bearer_token")
LEGACY_RESULT_FIELDS = ("site_url", "group_name", "success_count")
LEGACY_VERIFIED_RESULT_FIELDS = (*LEGACY_RESULT_FIELDS, "verified_revenue_jpy", "score_status", "run_id")
RESULT_FIELDS = (*LEGACY_RESULT_FIELDS, "revenue_jpy", "score_status", "run_id")
WEEKDAYS = "月火水木金土日"

CATEGORIES = {
    "confirmed_candidate",
    "idempotent_replay",
    "booking_rejected",
    "application_timeout",
    "application_overload",
    "client_timeout",
    "late_response",
    "infrastructure_suspected",
    "invalid_response",
}
EVIDENCE_METRICS = {
    "booking_preflight",
    "booking_run_complete",
    "booking_stats_reference",  # Completion marker in historical k6 evidence.
    "booking_sent",
    "booking_result",
    "booking_candidate",
}
LATENCY_METRICS = {
    "booking_response_duration_ms",
    "booking_commit_duration_ms",
}


class ConfigurationError(ValueError):
    """A validation failure with a message safe to show to the operator."""


class MissingDependencyError(FileNotFoundError):
    """A missing runtime dependency with a message safe to display."""


@dataclass(frozen=True)
class GroupSetting:
    site_url: str
    group_name: str
    bearer_token: str = field(repr=False)


def timestamp():
    now = datetime.now()
    return (
        f"{now:%Y/%m/%d}({WEEKDAYS[now.weekday()]}) "
        f"{now:%H:%M:%S}.{now.microsecond // 1000:03d}"
    )


def save_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def redact_message(message, secrets):
    message = str(message)
    for secret in sorted(set(secrets) - {""}, key=len, reverse=True):
        message = message.replace(secret, "[REDACTED]")
    return message


def redact_json_value(value, secrets):
    if isinstance(value, str):
        return redact_message(value, secrets)
    if isinstance(value, list):
        return [redact_json_value(item, secrets) for item in value]
    if isinstance(value, dict):
        return {
            redact_message(key, secrets): redact_json_value(item, secrets)
            for key, item in value.items()
        }
    return value


def has_control_characters(value):
    return any(ord(character) < 32 or 127 <= ord(character) <= 159 for character in value)


def normalize_site_url(raw):
    value = raw.strip()
    if (not value or has_control_characters(raw)
            or any(character.isspace() or character in "\\?#" for character in value)):
        raise ConfigurationError("Sites URLが不正です。")

    try:
        url = urlsplit(value)
        host, port = url.hostname, url.port
        if (url.scheme not in {"http", "https"} or not host or "@" in url.netloc
                or "%" in host or url.netloc.endswith(":")):
            raise ValueError

        if url.netloc.startswith("["):
            if not re.fullmatch(r"\[[^\[\]]+\](?::[0-9]+)?", url.netloc):
                raise ValueError
            host = f"[{ipaddress.IPv6Address(host)}]"
        else:
            host = host.encode("idna").decode("ascii").lower()
            if not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                       for label in host.removesuffix(".").split(".")):
                raise ValueError

        if port is not None:
            if not 1 <= port <= 65_535:
                raise ValueError
            if (url.scheme, port) not in {("https", 443), ("http", 80)}:
                host += f":{port}"
        return urlunsplit((url.scheme, host, url.path.rstrip("/"), "", ""))
    except ValueError:
        raise ConfigurationError("Sites URLが不正です。") from None


def validate_bearer_token(token):
    if not isinstance(token, str) or len(token) < 16 or not re.fullmatch(r"[\x21-\x7e]+", token):
        raise ConfigurationError("Bearer Tokenは接頭辞を付けず、空白を含まない16文字以上で指定してください。")


def load_group_settings(path=None):
    path = SETTING_FILE if path is None else Path(path)
    settings = []
    urls, names = set(), set()
    public_fields = set()
    try:
        with path.open(encoding="utf-8-sig", newline="") as source:
            reader = csv.reader(source, delimiter="\t", strict=True)
            fields = tuple(next(reader, []))
            if fields != SETTING_FIELDS:
                raise ConfigurationError("setting.tsvのヘッダーが不正です。")

            for row in reader:
                if not row:
                    continue
                if len(row) != len(fields):
                    raise ConfigurationError(f"setting.tsvの {reader.line_num} 行目の列数が不正です。")

                raw_url, raw_name, token = row
                url = normalize_site_url(raw_url)
                name = raw_name.strip()
                validate_bearer_token(token)
                formula_prefix = unicodedata.normalize("NFKC", name[:1])
                if (not name or has_control_characters(raw_name) or formula_prefix.startswith(("=", "+", "-", "@"))
                        or url in urls or name.casefold() in names):
                    raise ConfigurationError(
                        f"setting.tsvの {reader.line_num} 行目のグループ名またはURLが不正、もしくは重複しています。"
                    )
                settings.append(GroupSetting(url, name, token))
                urls.add(url)
                names.add(name.casefold())
                public_fields.update((raw_url, raw_name, url, unquote(url), name))
    except (csv.Error, UnicodeError):
        raise ConfigurationError("setting.tsvをUTF-8のTSVとして読み込めません。") from None

    if not settings:
        raise ConfigurationError("setting.tsvに有効なグループがありません。")
    if any(group.bearer_token in value for group in settings for value in public_fields):
        raise ConfigurationError("URLまたはグループ名に認証情報が含まれています。")
    return settings


def read_existing_results(path, settings):
    expected = {group.group_name: group.site_url for group in settings}
    try:
        with Path(path).open(encoding="utf-8-sig", newline="") as source:
            reader = csv.reader(source, delimiter="\t", strict=True)
            fields = tuple(next(reader, []))
            if fields not in (LEGACY_RESULT_FIELDS, LEGACY_VERIFIED_RESULT_FIELDS, RESULT_FIELDS):
                raise ConfigurationError("result.tsvのヘッダーが不正です。")
            rows = list(reader)
    except FileNotFoundError:
        return dict.fromkeys(expected)
    except (csv.Error, UnicodeError):
        raise ConfigurationError("result.tsvをUTF-8のTSVとして読み込めません。") from None

    results = {}
    for row in rows:
        if not row:
            continue
        if len(row) != len(fields):
            raise ConfigurationError("result.tsvの列数が不正です。")
        url, name, value = row[:3]
        if name in results or name not in expected or normalize_site_url(url) != expected[name]:
            raise ConfigurationError("setting.tsvとresult.tsvのURL・グループ名の対応が一致しません。")
        if value and not re.fullmatch(r"[0-9]+", value):
            raise ConfigurationError("result.tsvの成立件数が不正です。")
        if fields == LEGACY_RESULT_FIELDS:
            revenue = str(int(value) * BOOKING_PRICE_JPY) if value else ""
            status, run_id = ("PROVISIONAL" if value else ""), ""
        else:
            revenue, status, run_id = row[3:]
        if status not in {"", "PROVISIONAL", "VERIFIED", "INVALID"}:
            raise ConfigurationError("result.tsvの採点状態が不正です。")
        if status == "VERIFIED" or (status == "PROVISIONAL" and (value or revenue)):
            if not value or not re.fullmatch(r"[0-9]+", revenue) or int(revenue) != int(value) * BOOKING_PRICE_JPY:
                raise ConfigurationError("result.tsvの得点または成立件数が不正です。")
        elif value or revenue:
            raise ConfigurationError("result.tsvの採点状態と得点が一致しません。")
        # Older result files recorded a provisional count without a run ID.
        legacy_count = status == "PROVISIONAL" and value and not run_id
        if ((status and not legacy_count and not re.fullmatch(r"load-k6-[0-9a-f]{32}", run_id))
                or (not status and run_id)):
            raise ConfigurationError("result.tsvの計測IDが不正です。")
        results[name] = {
            "success_count": int(value) if value else None,
            "revenue_jpy": int(revenue) if revenue else None,
            "score_status": status,
            "run_id": run_id,
        } if status else None
    if results.keys() != expected.keys():
        raise ConfigurationError("setting.tsvとresult.tsvのグループ数が一致しません。")
    return results


def write_result_tsv(path, settings, results):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8-sig", newline="", dir=path.parent, prefix=".result-", delete=False,
        ) as output:
            temporary = Path(output.name)
            writer = csv.writer(output, delimiter="\t", lineterminator="\n")
            writer.writerow(RESULT_FIELDS)
            for group in settings:
                result = results.get(group.group_name) or {}
                writer.writerow((group.site_url, group.group_name, *(result.get(key) for key in RESULT_FIELDS[2:])))
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def publish_metrics(raw_path, metrics_path, secrets):
    """Publish k6 evidence atomically after checking both raw and JSON-escaped tokens."""
    if not raw_path.is_file():
        return False

    redacted = False
    # The sanitized copy stays beside the final file for atomic publication.
    with tempfile.TemporaryDirectory(prefix=".metrics-", dir=metrics_path.parent) as staging:
        clean_path = Path(staging) / "metrics.json"
        with raw_path.open(encoding="utf-8", newline="") as source, clean_path.open(
            "w", encoding="utf-8", newline=""
        ) as output:
            for line in source:
                has_raw_secret = redact_message(line, secrets) != line
                if not has_raw_secret and "\\" not in line:
                    output.write(line)
                    continue

                try:
                    record = json.loads(line)
                except (ValueError, RecursionError):
                    # A damaged line may contain an incomplete escaped credential.
                    output.write("invalid k6 metrics JSON\n")
                    redacted = redacted or has_raw_secret
                    continue

                clean_record = redact_json_value(record, secrets)
                if has_raw_secret or clean_record != record:
                    redacted = True
                    clean_line = json.dumps(clean_record, ensure_ascii=False)
                    if redact_message(clean_line, secrets) != clean_line:
                        clean_line = "invalid k6 metrics JSON"
                    output.write(clean_line + ("\n" if line.endswith("\n") else ""))
                else:
                    output.write(line)
        clean_path.replace(metrics_path)
    return redacted


def is_score_eligible(sent_ms, received_ms, commit_ms, valid_response):
    return (
        valid_response
        and 0 <= sent_ms < BOOKING_SEND_DURATION_MS
        and sent_ms <= received_ms <= BOOKING_ACCEPT_DEADLINE_MS
        and 0 <= commit_ms < BOOKING_COMMIT_TIMEOUT_MS
    )


def request_suffix(run_id, request_id):
    prefix = f"req-{run_id}-"
    if isinstance(request_id, str) and request_id.startswith(prefix):
        suffix = request_id[len(prefix):]
        if re.fullmatch(r"[1-9][0-9]*", suffix):
            return suffix
    raise ValueError("実行IDに対応しないリクエストIDです。")


def iter_metric_points(metrics_path):
    with metrics_path.open(encoding="utf-8") as source:
        for line_number, line in enumerate(source, 1):
            if not line.strip():
                continue
            try:
                record = json.loads(line)
                if not line.endswith("\n") or not isinstance(record, dict):
                    raise ValueError
            except ValueError:
                raise ValueError(f"計測JSONの {line_number} 行目が破損しています。") from None
            if record.get("type") == "Point":
                yield record["metric"], record["data"]


def latency_summary(samples):
    if not samples:
        return dict.fromkeys(("avg", "median", "p95", "p99", "max"))
    ordered = sorted(samples)

    def percentile(proportion):
        position = (len(ordered) - 1) * proportion
        lower = math.floor(position)
        return ordered[lower] + (ordered[math.ceil(position)] - ordered[lower]) * (position - lower)

    return {
        "avg": statistics.fmean(ordered),
        "median": statistics.median(ordered),
        "p95": percentile(0.95),
        "p99": percentile(0.99),
        "max": ordered[-1],
    }


def collect_score_candidates(metrics_path, run_id, *, require_complete=True):
    sent = {}
    results = {}
    candidates = {}
    preflight = None
    preflight_failure_kind = None
    preflight_http_status = None
    run_complete = False
    latency = {name: [] for name in LATENCY_METRICS}

    for metric, data in iter_metric_points(metrics_path):
        if metric in LATENCY_METRICS:
            value = data["value"]
            if type(value) not in {int, float} or not math.isfinite(value) or value < 0:
                raise ValueError("計測結果の応答時間が不正です。")
            latency[metric].append(value)
            continue

        if metric not in EVIDENCE_METRICS:
            continue
        tags = data["tags"]
        value = data["value"]
        if tags.get("run_id") != run_id:
            raise ValueError("計測証跡の実行IDが一致しません。")
        if type(value) not in {int, float} or value not in {0, 1}:
            raise ValueError("計測証跡のカウンター値が不正です。")

        if metric == "booking_preflight":
            if preflight is not None:
                raise ValueError("事前確認の記録が重複しています。")
            preflight = value
            preflight_failure_kind = tags.get("failure_kind", "none" if value == 1 else "unknown")
            raw_status = tags.get("http_status")
            if raw_status is not None:
                if not isinstance(raw_status, str) or not re.fullmatch(r"0|[1-5][0-9]{2}", raw_status):
                    raise ValueError("事前確認のHTTPステータスが不正です。")
                preflight_http_status = int(raw_status)

            if preflight_failure_kind not in ("none", "target_configuration", "unknown"):
                raise ValueError("事前確認のエラー分類が不正です。")
            if value == 1 and (preflight_failure_kind != "none" or preflight_http_status not in {None, 200}):
                raise ValueError("事前確認の成功記録が不正です。")
            if value == 0 and preflight_failure_kind == "none":
                raise ValueError("事前確認の失敗記録が不正です。")
            if preflight_failure_kind == "target_configuration" and preflight_http_status not in {401, 403, 404}:
                raise ValueError("事前確認のエラー分類とHTTPステータスが一致しません。")
            continue

        if value != 1:
            raise ValueError("計測証跡のカウンター値が不正です。")

        if metric in {"booking_run_complete", "booking_stats_reference"}:
            if run_complete:
                raise ValueError("計測終了の記録が重複しています。")
            run_complete = True
            continue

        request_id = tags["request_id"]
        request_suffix(run_id, request_id)
        if metric == "booking_sent":
            sent_ms = int(tags["sent_ms"])
            if request_id in sent or not 0 <= sent_ms < BOOKING_SEND_DURATION_MS:
                raise ValueError("送信証跡の重複または送信時刻の範囲外を検出しました。")
            sent[request_id] = sent_ms
        elif metric == "booking_result":
            category = tags["category"]
            normal_201 = tags["normal_201"]
            status = int(tags["http_status"])
            if (request_id in results or category not in CATEGORIES
                    or normal_201 not in {"true", "false"}
                    or (normal_201 == "true" and status != 201)
                    or not (status == 0 or 100 <= status <= 599)):
                raise ValueError("応答証跡の重複または値の不整合を検出しました。")
            results[request_id] = (category, status, int(tags["received_ms"]), normal_201 == "true")
        elif metric == "booking_candidate":
            if request_id in candidates:
                raise ValueError("採点候補のリクエストIDが重複しています。")
            candidates[request_id] = {
                "request_id": request_id,
                "booking_id": tags["booking_id"],
                "sent_ms": int(tags["sent_ms"]),
                "received_ms": int(tags["received_ms"]),
                "commit_ms": float(tags["commit_ms"]),
            }

    if require_complete and (preflight != 1 or not run_complete):
        raise ValueError("事前確認または終了時の証跡を確認できません。")
    if not results.keys() <= sent.keys() or not candidates.keys() <= sent.keys():
        raise ValueError("送信記録のない応答または候補を検出しました。")
    expected_candidates = {
        key for key, (category, _, _, _) in results.items()
        if category == "confirmed_candidate"
    }
    if require_complete and candidates.keys() != expected_candidates:
        raise ValueError("成立応答と採点候補の証跡が一致しません。")

    booking_ids = set()
    for request_id, row in candidates.items():
        category, _, received_ms, normal_201 = results[request_id]
        if (row["sent_ms"] != sent[request_id] or row["received_ms"] != received_ms
                or not is_score_eligible(row["sent_ms"], received_ms, row["commit_ms"],
                                         normal_201 and category == "confirmed_candidate")):
            raise ValueError("採点候補の時刻または応答証跡が一致しません。")
        booking_id = row["booking_id"]
        if not isinstance(booking_id, str) or not booking_id.strip() or booking_id in booking_ids:
            raise ValueError("予約IDの重複または値の不整合を検出しました。")
        booking_ids.add(booking_id)

    breakdown = Counter(category for category, _, _, _ in results.values())
    completed = sum(status != 0 for _, status, _, _ in results.values())
    completed_in_window = sum(
        status != 0 and received_ms <= BOOKING_ACCEPT_DEADLINE_MS
        for _, status, received_ms, _ in results.values()
    )
    return {
        "run_id": run_id,
        "vus": BOOKING_VUS,
        "send_duration_ms": BOOKING_SEND_DURATION_MS,
        "accept_deadline_ms": BOOKING_ACCEPT_DEADLINE_MS,
        "commit_timeout_ms": BOOKING_COMMIT_TIMEOUT_MS,
        "booking_price_jpy": BOOKING_PRICE_JPY,
        "http_protocol": "HTTP/1.1",
        "connection_reuse": False,
        "preflight_failure_kind": preflight_failure_kind,
        "preflight_http_status": preflight_http_status,
        "sent_count": len(sent),
        "completed_count": completed,
        "normal_201_count": sum(normal for _, _, _, normal in results.values()),
        "interrupted_count": len(sent) - len(results),
        "unfinished_at_deadline_count": len(sent) - completed_in_window,
        "candidate_count": len(candidates),
        "candidate_revenue_jpy": len(candidates) * BOOKING_PRICE_JPY,
        "drained_candidate_count": sum(
            row["received_ms"] >= BOOKING_SEND_DURATION_MS for row in candidates.values()
        ),
        "application_503_count": sum(
            category == "application_overload" and status == 503
            for category, status, _, _ in results.values()
        ),
        "application_429_count": sum(
            category == "application_overload" and status == 429
            for category, status, _, _ in results.values()
        ),
        "application_timeout_count": breakdown["application_timeout"],
        "client_timeout_count": breakdown["client_timeout"],
        "invalid_response_count": breakdown["invalid_response"],
        "breakdown": dict(breakdown),
        "response_duration_ms": latency_summary(latency["booking_response_duration_ms"]),
        "commit_duration_ms": latency_summary(latency["booking_commit_duration_ms"]),
        "candidates": list(candidates.values()),
        "score_status": "INVALID" if breakdown["infrastructure_suspected"] else "PROVISIONAL",
    }


def verify_k6_options(options):
    scenarios = options.get("scenarios") or {}
    scenario = scenarios.get("booking_load") or {}
    if (options.get("noConnectionReuse") is not True
            or scenarios.keys() != {"booking_load"}
            or scenario.get("executor") != "constant-vus"
            or scenario.get("vus") != BOOKING_VUS
            or scenario.get("duration") != f"{BOOKING_SEND_DURATION_MS // 1_000}s"
            or scenario.get("gracefulStop") != f"{(BOOKING_ACCEPT_DEADLINE_MS - BOOKING_SEND_DURATION_MS) // 1_000}s"
            or scenario.get("startTime") not in {None, "0s"}
            or options.get("thresholds") != {"booking_preflight": ["count==1"]}):
        raise ValueError("k6の実効設定が競技仕様と一致しません。")


def require_k6():
    search_path = os.environ.get("PATH", os.defpath)
    if os.name == "nt" and (program_files := os.environ.get("ProgramFiles")):
        # Explorer or an open terminal can retain the PATH from before installation.
        search_path += os.pathsep + str(Path(program_files) / "k6")
    executable = shutil.which("k6", path=search_path)
    if not executable:
        raise MissingDependencyError("k6が見つかりません。Windowsでは winget install k6 --source winget で導入できます。")
    if not SCENARIO.is_file():
        raise MissingDependencyError("booking_scenario.jsが見つかりません。run_k6.pyと同じフォルダーに置いてください。")
    return executable


def stop_process(process):
    if process.poll() is not None:
        return
    try:
        process.terminate()
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        process.wait()


def run_scenario(command, env, log):
    timed_out = threading.Event()
    with subprocess.Popen(
        command,
        cwd=ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    ) as process:
        def watchdog():
            if process.poll() is None:
                timed_out.set()
                try:
                    process.kill()
                except ProcessLookupError:
                    pass

        timer = threading.Timer(K6_PROCESS_TIMEOUT_SECONDS, watchdog)
        timer.daemon = True
        try:
            timer.start()
            for line in process.stdout:
                log(line, k6_output=True)
            rc = process.wait()
            if timed_out.is_set():
                raise TimeoutError("k6プロセスが実行上限時間を超過しました。")
            return rc, False
        except BaseException as exc:
            stop_process(process)
            if isinstance(exc, KeyboardInterrupt):
                return process.returncode, True
            raise
        finally:
            timer.cancel()
            if timer.ident is not None:
                timer.join()


def run_one_group(base_url, token, *, group_name, run_id, redact_tokens=()):
    raw_url = base_url
    base_url = normalize_site_url(base_url)
    validate_bearer_token(token)
    if not re.fullmatch(r"load-k6-[0-9a-f]{32}", run_id):
        raise ValueError("run_idが不正です。")
    secrets = (token, *redact_tokens)
    public_fields = (raw_url, base_url, unquote(base_url), group_name, run_id)
    if any(secret and any(secret in value for value in public_fields) for secret in secrets):
        raise ConfigurationError("計測の識別情報に認証情報が含まれている可能性があります。")

    run_dir = RESULTS_DIR / run_id
    run_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
    metrics_path = run_dir / "metrics.json"
    score_path = run_dir / "score.json"
    config_path = run_dir / "k6-config.json"
    save_json(config_path, {})

    env = {key: value for key, value in os.environ.items() if not key.upper().startswith("K6_")}
    go_debug = [
        entry for entry in env.get("GODEBUG", "").split(",")
        if entry and not entry.startswith("http2client=")
    ]
    env.update({
        "GODEBUG": ",".join([*go_debug, "http2client=0"]),
        "K6_NO_USAGE_REPORT": "true",
        "BASE_URL": base_url,
        "RUN_BEARER_TOKEN": token,
        "BOOKING_RUN_ID": run_id,
        "BOOKING_VUS": str(BOOKING_VUS),
        "BOOKING_SEND_DURATION_MS": str(BOOKING_SEND_DURATION_MS),
        "BOOKING_ACCEPT_DEADLINE_MS": str(BOOKING_ACCEPT_DEADLINE_MS),
        "BOOKING_COMMIT_TIMEOUT_MS": str(BOOKING_COMMIT_TIMEOUT_MS),
        "BOOKING_PRICE_JPY": str(BOOKING_PRICE_JPY),
    })

    with LOG_FILE.open("a", encoding="utf-8", newline="\n") as log_file:
        def log(message, *, k6_output=False):
            message = redact_message(message, secrets)
            print(message, end="" if k6_output and message.endswith("\n") else "\n", flush=True)
            for line in message.splitlines():
                if line.strip():
                    log_file.write(f"{timestamp()} [{group_name}] {line}\n")
            log_file.flush()

        score = {
            "run_id": run_id,
            "site_url": base_url,
            "group_name": group_name,
            "vus": BOOKING_VUS,
            "send_duration_ms": BOOKING_SEND_DURATION_MS,
            "accept_deadline_ms": BOOKING_ACCEPT_DEADLINE_MS,
            "commit_timeout_ms": BOOKING_COMMIT_TIMEOUT_MS,
            "score_status": "INVALID",
            "k6_exit_code": None,
        }
        rc = 1
        try:
            executable = require_k6()

            log("性能競技を開始します。")
            log(f"run_id={run_id}")
            log(f"接続先 {base_url}")
            log(f"VU {BOOKING_VUS}｜送信 {BOOKING_SEND_DURATION_MS / 1_000:g}秒｜受付期限 {BOOKING_ACCEPT_DEADLINE_MS / 1_000:g}秒｜DB確定 {BOOKING_COMMIT_TIMEOUT_MS}ms")

            common = ["--no-color", "--config", str(config_path)]
            inspected = subprocess.run(
                [executable, "inspect", "--include-system-env-vars", *common, SCENARIO.name],
                cwd=ROOT,
                env=env,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                timeout=K6_INSPECT_TIMEOUT_SECONDS,
            )
            if inspected.stderr:
                log(inspected.stderr, k6_output=True)
            if inspected.returncode:
                rc = inspected.returncode
                score["k6_inspect_exit_code"] = rc
                raise ValueError("k6の事前設定検証に失敗しました。")
            verify_k6_options(json.loads(inspected.stdout))

            # Keep raw k6 output out of the project, which may be synced to cloud storage.
            with tempfile.TemporaryDirectory(prefix="hotel-pulse-k6-") as staging:
                raw_path = Path(staging) / "metrics.json"
                command = [executable, "run", *common, "--out", f"json={raw_path}", SCENARIO.name]
                interrupted = False
                try:
                    rc, interrupted = run_scenario(command, env, log)
                    score["k6_exit_code"] = rc
                finally:
                    try:
                        metrics_redacted = publish_metrics(raw_path, metrics_path, secrets)
                    finally:
                        if interrupted:
                            raise KeyboardInterrupt
            if metrics_redacted:
                raise ValueError("計測証跡に認証情報が含まれていたため、計測を無効にしました。")
            if rc:
                try:
                    score.update(collect_score_candidates(metrics_path, run_id, require_complete=False))
                except (OSError, ValueError, KeyError, TypeError):
                    log("中断した計測の集計は取得できませんでした。")
                score.update(score_status="INVALID", reason="k6_nonzero_exit")
            else:
                score.update(collect_score_candidates(metrics_path, run_id))
                if score["score_status"] == "INVALID":
                    rc = 1
                    score["reason"] = "infrastructure_suspected"

        except KeyboardInterrupt:
            rc = 130
            score.update(score_status="INVALID", reason="operator_interrupted")
            log("処理を中断しました。")
        except subprocess.TimeoutExpired:
            rc = 1
            score.update(score_status="INVALID", reason="k6_inspect_timeout")
            log("k6の事前設定検証が実行上限時間を超過しました。")
        except (OSError, ValueError, KeyError, TypeError) as exc:
            rc = rc or 1
            score.update(score_status="INVALID", reason=type(exc).__name__)
            log(f"[ERROR] {exc}")

        save_json(score_path, score)
        if score["score_status"] == "PROVISIONAL":
            log(f"送信 {score['sent_count']}件｜HTTP応答完了 {score['completed_count']}件｜受付終了時未完了 {score['unfinished_at_deadline_count']}件")
            log(f"暫定採点 {score['candidate_count']}件（送信終了後の応答 {score['drained_candidate_count']}件）｜{score['candidate_revenue_jpy']:,}円")
        else:
            log("計測無効。原因を確認してから再計測してください。")
        log(f"k6終了コード {score['k6_exit_code']}｜{score['score_status']}｜{score_path}")
        return rc, score


def batch_log(message, secrets=()):
    message = redact_message(message, secrets)
    print(message, flush=True)
    with LOG_FILE.open("a", encoding="utf-8", newline="\n") as output:
        output.write(f"{timestamp()} [batch] {message}\n")


def wait_for_recovery(started_at, finished_at, *, clock=time.monotonic, sleeper=time.sleep):
    next_start = max(started_at + MIN_GROUP_CYCLE_SECONDS, finished_at + RECOVERY_SECONDS)
    delay = max(0, next_start - clock())
    if delay:
        batch_log(f"回復待機 {delay:.1f}秒")
        sleeper(delay)


def extract_success_count(rc, score):
    if (rc != 0 or type(score.get("k6_exit_code")) is not int or score["k6_exit_code"] != 0
            or score.get("score_status") != "PROVISIONAL"):
        return None
    count = score.get("candidate_count")
    if type(count) is not int or count < 0:
        raise ConfigurationError("採点候補件数が不正です。")
    return count


def rank_scored_groups(settings, results):
    scores = []
    for group in settings:
        result = results.get(group.group_name)
        if (result and result["score_status"] in {"PROVISIONAL", "VERIFIED"}
                and result["revenue_jpy"] is not None):
            scores.append({"group_name": group.group_name, **result})
    scores.sort(key=lambda score: -score["revenue_jpy"])

    ranking = []
    for position, score in enumerate(scores, start=1):
        tied = ranking and score["revenue_jpy"] == ranking[-1]["revenue_jpy"]
        ranking.append({"rank": ranking[-1]["rank"] if tied else position, **score})
    return ranking


def can_continue_after_invalid(score):
    return (
        score.get("score_status") == "INVALID"
        and score.get("reason") == "k6_nonzero_exit"
        and type(score.get("k6_exit_code")) is int and score["k6_exit_code"] != 0
        and score.get("preflight_failure_kind") == "target_configuration"
        and score.get("preflight_http_status") in (401, 403, 404)
        and score.get("sent_count") == 0
        and not (score.get("breakdown") or {}).get("infrastructure_suspected")
    )


@contextmanager
def batch_lock():
    directory = RESULTS_DIR / "batches"
    directory.mkdir(parents=True, exist_ok=True)
    # Leave the lock file in place so all processes lock the same file.
    with (directory / ".lock").open("a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt

                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                raise ConfigurationError("別の一括計測または再計測が実行中です。") from None
            raise
        yield


def run_batch(group_name=None, *, settings_path=None, result_path=None, runner=None,
              clock=time.monotonic, sleeper=time.sleep):
    settings = load_group_settings(settings_path)
    result_path = RESULT_FILE if result_path is None else Path(result_path)
    selected = [group for group in settings if group_name is None or group.group_name == group_name]
    if not selected:
        raise ConfigurationError("指定グループがsetting.tsvに見つかりません。")
    require_k6()
    with batch_lock():
        return run_selected_groups(
            settings, selected, result_path, rerun=group_name is not None,
            runner=run_one_group if runner is None else runner,
            clock=clock, sleeper=sleeper,
        )


def run_selected_groups(settings, selected, result_path, *, rerun, runner, clock, sleeper):
    results = read_existing_results(result_path, settings) if rerun and result_path is not None else {}
    all_tokens = tuple(group.bearer_token for group in settings)

    batch_id = f"batch-{uuid.uuid4().hex}"
    path = RESULTS_DIR / "batches" / batch_id / "batch.json"
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=False)
    if result_path is None:
        result_path = path.with_name("result.tsv")
    manifest = {
        "batch_id": batch_id,
        "started_at": timestamp(),
        "status": "RUNNING",
        "groups": [
            {
                "site_url": group.site_url,
                "group_name": group.group_name,
                "previous_success_count": (results.get(group.group_name) or {}).get("success_count"),
                "run_id": None,
                "status": "PENDING",
                "success_count": None,
            }
            for group in selected
        ],
    }
    for group in selected:
        results[group.group_name] = None

    invalid_count = 0
    active_entry = None
    try:
        save_json(path, manifest)
        write_result_tsv(result_path, settings, results)
        mode = "再計測" if rerun else "一括計測"
        batch_log(f"HOTEL-PULSE 性能競技 {mode}開始｜対象 {len(selected)}グループ｜{batch_id}", all_tokens)
        batch_log(
            f"計測条件 {BOOKING_VUS} VU / 送信{BOOKING_SEND_DURATION_MS // 1_000}秒 / "
            f"受付{BOOKING_ACCEPT_DEADLINE_MS // 1_000}秒 / リカバリー{RECOVERY_SECONDS}秒",
            all_tokens,
        )

        for index, (group, entry) in enumerate(zip(selected, manifest["groups"]), start=1):
            active_entry = entry
            run_id = f"load-k6-{uuid.uuid4().hex}"
            entry.update(run_id=run_id, status="RUNNING")
            save_json(path, manifest)
            batch_log(f"計測開始 [{index}/{len(selected)}] {group.group_name}｜{group.site_url}", all_tokens)
            started = clock()

            rc, score = runner(
                group.site_url, group.bearer_token, group_name=group.group_name,
                run_id=run_id, redact_tokens=all_tokens,
            )
            finished = clock()
            if rc == 130:
                raise KeyboardInterrupt
            if score.get("run_id") != run_id:
                raise ConfigurationError("計測IDが一致しません。")

            count = extract_success_count(rc, score)
            k6_exit_code = score.get("k6_exit_code")
            entry["k6_exit_code"] = k6_exit_code if type(k6_exit_code) is int else None
            if count is not None:
                revenue = count * BOOKING_PRICE_JPY
                result = {"run_id": run_id, "score_status": "PROVISIONAL",
                          "success_count": count, "revenue_jpy": revenue}
                results[group.group_name] = result
                write_result_tsv(result_path, settings, results)
                entry.update(result, status="PROVISIONAL")
                outcome = f"暫定成立 {count:,}件｜{revenue:,}円"
            elif rc != 0 and can_continue_after_invalid(score):
                result = {"run_id": run_id, "score_status": "INVALID", "success_count": None,
                          "revenue_jpy": None}
                results[group.group_name] = result
                write_result_tsv(result_path, settings, results)
                entry.update(result, status="INVALID", reason="target_configuration")
                outcome = f"計測無効（事前確認 HTTP {score['preflight_http_status']}）"
                invalid_count += 1
            else:
                entry.update(status="INVALID", score_status="INVALID", reason="unsafe_to_continue")
                manifest.update(status="STOPPED", finished_at=timestamp())
                save_json(path, manifest)
                batch_log(f"{group.group_name} の計測で停止しました。計測証跡を確認してください。", all_tokens)
                return 1

            save_json(path, manifest)
            batch_log(f"完了 {index}/{len(selected)}｜{group.group_name}｜{outcome}", all_tokens)
            wait_for_recovery(started, finished, clock=clock, sleeper=sleeper)

        completion = "COMPLETED_WITH_INVALID" if invalid_count else "COMPLETED"
        ranking = rank_scored_groups(settings, results)
        manifest.update(status=completion, finished_at=timestamp(), ranking=ranking)
        save_json(path, manifest)
        batch_log("得点ランキング", all_tokens)
        if not ranking:
            batch_log("有効な計測結果はありません。", all_tokens)
        for item in ranking:
            batch_log(
                f"{item['rank']}位 {item['group_name']}｜{item['revenue_jpy']:,}円｜"
                f"成立 {item['success_count']:,}件",
                all_tokens,
            )
        batch_log(
            f"{mode}終了｜有効 {len(selected) - invalid_count}/{len(selected)}グループ｜"
            f"計測無効 {invalid_count}グループ｜結果 {result_path}",
            all_tokens,
        )
        return 1 if invalid_count else 0
    except (KeyboardInterrupt, Exception) as exc:
        interrupted = isinstance(exc, KeyboardInterrupt)
        manifest.update(status="INTERRUPTED" if interrupted else "STOPPED", finished_at=timestamp())
        if active_entry is not None and active_entry["status"] == "RUNNING":
            active_entry["status"] = "INTERRUPTED" if interrupted else "INVALID"
            group_name = active_entry["group_name"]
            attempted_result = results[group_name]
            if attempted_result is not None:
                # An interruption can arrive just after the atomic TSV replacement.
                try:
                    published = read_existing_results(result_path, settings)[group_name]
                except (OSError, ValueError):
                    pass
                else:
                    if published == attempted_result:
                        active_entry.update(published, status=published["score_status"])
        try:
            save_json(path, manifest)
        except OSError:
            pass
        if interrupted:
            print("一括計測を中断しました。", flush=True)
            return 130
        raise


def run_competition(*, runner=None, clock=time.monotonic, sleeper=time.sleep):
    base_url = normalize_site_url(os.environ.get("BASE_URL", ""))
    token = os.environ.get("RUN_BEARER_TOKEN", "")
    validate_bearer_token(token)
    require_k6()
    try:
        settings = load_group_settings()
    except FileNotFoundError:
        settings = []
    matched = next((group for group in settings if group.site_url == base_url), None)
    if matched is None:
        group = GroupSetting(base_url, "single-env", token)
        settings = [group]
        result_path = None
    else:
        group = GroupSetting(base_url, matched.group_name, token)
        settings = [group if setting is matched else setting for setting in settings]
        result_path = RESULT_FILE
    with batch_lock():
        return run_selected_groups(
            settings, [group], result_path, rerun=True,
            runner=run_one_group if runner is None else runner,
            clock=clock, sleeper=sleeper,
        )


def parse_args():
    parser = argparse.ArgumentParser(
        description="HOTEL-PULSEの性能計測とk6証跡による暫定採点",
        allow_abbrev=False, exit_on_error=False,
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--group", help="再計測対象のグループ名")
    mode.add_argument("--single-env", action="store_true", help="環境変数による開発用単一計測")
    try:
        args, unknown = parser.parse_known_args()
    except argparse.ArgumentError:
        parser.error("引数の組み合わせまたは形式が不正です。--helpで使用方法を確認してください。")
    if unknown:
        parser.error("未対応の引数が指定されました。--helpで使用方法を確認してください。")
    return args


def main():
    try:
        args = parse_args()
        for stream in (sys.stdout, sys.stderr):
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(errors="replace")

        if args.single_env:
            return run_competition()
        return run_batch(group_name=args.group)
    except KeyboardInterrupt:
        print("処理を中断しました。", file=sys.stderr)
        return 130
    except (ConfigurationError, MissingDependencyError) as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
    except FileNotFoundError as exc:
        if exc.filename == str(SETTING_FILE):
            print("[ERROR] setting.tsvが見つかりません。"
                  "site_url、group_name、bearer_tokenの3列をタブ区切りで用意してください。", file=sys.stderr)
        else:
            print("[ERROR] 必要なファイルまたはコマンドが見つかりません。入力ファイルとk6のPATHを確認してください。", file=sys.stderr)
    except OSError:
        print("[ERROR] ファイルの読み書きまたはプロセスの起動に失敗しました。result.tsvをExcelで開いている場合は閉じてください。", file=sys.stderr)
    except Exception:
        print("[ERROR] 処理に失敗しました。入力内容または計測証跡を確認してください。", file=sys.stderr)
    return 1


def run_cli():
    status = main()
    if os.name == "nt" and not sys.argv[1:] and sys.stdin is not None and sys.stdin.isatty():
        print(f"終了コード {status}", flush=True)
        try:
            subprocess.call([os.environ.get("COMSPEC") or "cmd.exe", "/d", "/c", "pause"])
        except (KeyboardInterrupt, OSError):
            pass
    return status


if __name__ == "__main__":
    sys.exit(run_cli())
