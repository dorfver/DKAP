@echo off
REM Copies the local test database (users, suppliers, bills, agreements, uploaded files, audit trail) to one file in the
REM "backup" folder next to this script, to carry to another PC (restore-local.cmd there). The portal must be running.
cd /d "%~dp0deploy"
if not exist "%~dp0backup" mkdir "%~dp0backup"
for /f %%t in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd_HHmm"') do set "TS=%%t"
set "OUT=%~dp0backup\dkap_local_%TS%.sql"
echo Writing %OUT% ...
docker compose -f docker-compose.local.yml exec -T db pg_dump -U dkap -d dkap --no-owner --no-privileges > "%OUT%"
if errorlevel 1 (echo Backup failed. Is the portal running? Start it with start-local.cmd first. & pause & goto :eof)
for %%A in ("%OUT%") do echo Done: %%~nxA (%%~zA bytes). Copy it to the other PC, into the "backup" folder next to restore-local.cmd.
pause
