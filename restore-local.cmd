@echo off
REM Replaces this PC's local test database with a copy made by backup-local.cmd (the newest file in the "backup" folder,
REM or the file given: restore-local.cmd backup\dkap_local_20261124_2140.sql). Everything in this PC's local portal is replaced.
REM v46j: also clears schema mx (portal copy of Oracle data, v46g) so the restore does not stop on "schema mx already exists".
REM v48a (Decision Log 3.95): the file is found from any folder (full path, a path from where you ran it, or just the file name
REM in the "backup" folder) and is checked BEFORE anything is cleared - a missing, empty or wrong file stops with no change.
setlocal
set "IN="
if not "%~1"=="" (
  if exist "%~f1" set "IN=%~f1"
  if not defined IN if exist "%~dp0%~1" set "IN=%~dp0%~1"
  if not defined IN if exist "%~dp0backup\%~nx1" set "IN=%~dp0backup\%~nx1"
  if not defined IN (echo The file "%~1" was not found - nothing was changed. & echo Give the full path, or put it in the backup folder next to this script. & pause & goto :eof)
)
if not defined IN for /f "delims=" %%f in ('dir /b /o-d "%~dp0backup\dkap_local_*.sql" 2^>nul') do if not defined IN set "IN=%~dp0backup\%%f"
if not defined IN (echo No backup file found in the backup folder - nothing was changed. & pause & goto :eof)
for %%A in ("%IN%") do if %%~zA LSS 1000 (echo "%IN%" is empty or too small to be a backup - nothing was changed. & pause & goto :eof)
findstr /m /c:"PostgreSQL database dump" "%IN%" >nul 2>&1
if errorlevel 1 (echo "%IN%" is not a backup made by backup-local.cmd - nothing was changed. & pause & goto :eof)
echo This REPLACES the local test data on this PC with:
echo   %IN%
pause
cd /d "%~dp0deploy"
docker compose -f docker-compose.local.yml stop app >nul 2>&1
docker compose -f docker-compose.local.yml up -d db
if errorlevel 1 (echo Could not start the database. Is Docker Desktop running? Nothing was changed. & pause & goto :eof)
echo Waiting for the database...
:wait
timeout /t 3 /nobreak >nul
docker compose -f docker-compose.local.yml exec -T db pg_isready -U dkap -d dkap >nul 2>&1 || goto wait
docker compose -f docker-compose.local.yml exec -T db psql -q -U dkap -d dkap -c "DROP SCHEMA IF EXISTS mx CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
docker compose -f docker-compose.local.yml exec -T db psql -q -v ON_ERROR_STOP=1 -U dkap -d dkap < "%IN%"
if errorlevel 1 (echo Restore failed - send the messages above. & pause & goto :eof)
echo Restored. Now start the portal: start-local-oracle.cmd (office / VPN) or start-local.cmd (no Oracle).
pause
