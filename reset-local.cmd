@echo off
cd /d "%~dp0deploy"
echo This deletes all local test data (users, changes, audit trail).
pause
docker compose -f docker-compose.local.yml down -v
echo Done. Run start-local.cmd to begin again.
pause
