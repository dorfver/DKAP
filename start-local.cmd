@echo off
REM Dorf Ketal AP Portal - local test version. Needs Docker Desktop running.
cd /d "%~dp0deploy"
echo Building and starting the portal (first time takes 5-10 minutes)...
docker compose -f docker-compose.local.yml up -d --build
if errorlevel 1 goto failed
echo Waiting for the portal to answer...
:wait
timeout /t 3 /nobreak >nul
curl -s http://localhost:8080/api/health >nul 2>&1 || goto wait
echo Loading masters, lists of values and the test users (safe to repeat)...
docker compose -f docker-compose.local.yml exec -T app node dist/src/seed.js
docker compose -f docker-compose.local.yml exec -T app node dist/src/bootstrap.js admin.test@dorfketal.com "Test Admin" admin2.test@dorfketal.com "Second Admin" fin1.test@dorfketal.com "Finance One" fin2.test@dorfketal.com "Finance Two"
start "" http://localhost:8080/dev/mail
start "" http://localhost:8080/
echo.
echo Portal: http://localhost:8080    Test mailbox: http://localhost:8080/dev/mail
echo To stop: run stop-local.cmd
pause
goto :eof
:failed
echo.
echo Could not start. Is Docker Desktop running? If the error mentions docker.io or a timeout,
echo the office network is blocking Docker Hub - send the message above to Claude.
pause
