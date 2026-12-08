@echo off
REM Local test version WITH the Oracle read-back (EBS_TEST, read-only user XXDK_PORTAL).
REM Your PC must reach 172.25.25.112 port 1531 (office network / VPN). The password is typed here,
REM kept only in this window's memory and never written to a file.
cd /d "%~dp0deploy"
for /f "usebackq delims=" %%p in (`powershell -NoProfile -Command "$s=Read-Host 'XXDK_PORTAL password' -AsSecureString; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))"`) do set "ORACLE_PASSWORD=%%p"
if "%ORACLE_PASSWORD%"=="" (echo No password given. & pause & goto :eof)
docker compose -f docker-compose.local.yml up -d --build
if errorlevel 1 (echo Could not start. Is Docker Desktop running? & pause & goto :eof)
set "ORACLE_PASSWORD="
echo Waiting for the portal to answer...
:wait
timeout /t 3 /nobreak >nul
curl -s http://localhost:8080/api/health >nul 2>&1 || goto wait
docker compose -f docker-compose.local.yml exec -T app node dist/src/seed.js
docker compose -f docker-compose.local.yml exec -T app node dist/src/bootstrap.js admin.test@dorfketal.com "Test Admin" admin2.test@dorfketal.com "Second Admin" fin1.test@dorfketal.com "Finance One" fin2.test@dorfketal.com "Finance Two"
start "" http://localhost:8080/#oracle
echo.
echo Portal: http://localhost:8080  (Administration ^> Oracle connection)   Test mailbox: http://localhost:8080/dev/mail
pause
