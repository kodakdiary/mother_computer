@echo off
cd /d "%~dp0"

echo ===== contest-4days =====
git -C "contest-4days" pull --ff-only origin contest-4days

echo ===== kodaka-app =====
git -C "kodaka-app" pull --ff-only origin kodaka-app

echo ===== main =====
git -C "main" pull --ff-only origin main

timeout 300