@echo off
cd /d "%~dp0deploy"
docker compose -f docker-compose.local.yml down
echo Stopped. Your test data is kept for next time.
pause
