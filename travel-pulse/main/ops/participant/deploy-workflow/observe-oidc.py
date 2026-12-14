"""Print only the verified GitHub OIDC audience and subject from the current job."""

import base64
import json
import os
from urllib.parse import parse_qs, urlsplit, urlunsplit, urlencode
from urllib.request import Request, HTTPRedirectHandler, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        return None


def main():
    repository = os.environ["GITHUB_REPOSITORY"]
    owner, repo = repository.split("/")
    owner_id = os.environ["GITHUB_REPOSITORY_OWNER_ID"]
    repo_id = os.environ["GITHUB_REPOSITORY_ID"]
    environment = os.environ["TP_DEPLOY_ENVIRONMENT"]
    expected_subject = os.environ["TP_EXPECTED_OIDC_SUBJECT"]
    legacy_subject = f"repo:{repository}:environment:{environment}"
    immutable_subject = f"repo:{owner}@{owner_id}/{repo}@{repo_id}:environment:{environment}"
    if expected_subject not in {legacy_subject, immutable_subject}:
        raise ValueError("Expected subject does not identify the current repository and environment")

    split = urlsplit(os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"])
    if (split.scheme != "https" or not split.hostname or not split.hostname.endswith(".actions.githubusercontent.com")
            or split.username or split.password or split.port not in {None, 443}):
        raise ValueError("Unexpected GitHub OIDC token endpoint")
    query = parse_qs(split.query)
    query["audience"] = ["sts.amazonaws.com"]
    url = urlunsplit(split._replace(query=urlencode(query, doseq=True)))
    request = Request(url, headers={"Authorization": "Bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]})
    with build_opener(NoRedirect).open(request, timeout=15) as response:
        token = json.load(response)["value"]
    payload = token.split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    expected = {
        "iss": "https://token.actions.githubusercontent.com",
        "aud": "sts.amazonaws.com",
        "repository": repository,
        "repository_id": repo_id,
        "repository_owner_id": owner_id,
        "ref": "refs/heads/main",
        "environment": environment,
        "sub": expected_subject,
    }
    if any(claims.get(name) != value for name, value in expected.items()):
        raise ValueError("GitHub OIDC issuer, audience, repository, branch or subject did not match")
    print("aud=" + claims["aud"])
    print("sub=" + claims["sub"])


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, IndexError, OSError):
        raise SystemExit("Could not verify the participant repository's GitHub OIDC identity") from None
