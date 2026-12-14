#!/usr/bin/env bash
# team1 を正として team2〜team6 を作り直す（team1 を直したら流す）。違うのは versions.tf の backend の key の1行だけ
set -euo pipefail
cd "$(dirname "$0")"
for n in 2 3 4 5 6; do
  mkdir -p "team$n"
  for f in main.tf versions.tf .terraform.lock.hcl; do cp "team1/$f" "team$n/$f"; done
  sed -i "s|key *= \"teams/team1/terraform.tfstate\"|key          = \"teams/team$n/terraform.tfstate\"|" "team$n/versions.tf"
done
bash check-same.sh
