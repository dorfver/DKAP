Oracle Instant Client for the portal image (Release 2, Oracle read-back).
Normally empty: the Docker build downloads instantclient-basic-linux.x64-21.23.0.0.0dbru.zip from Oracle.
If the build machine cannot reach download.oracle.com, download that file on a PC from
https://www.oracle.com/database/technologies/instant-client/linux-x86-64-downloads.html
(section "Version 21", Basic Package, ZIP) and put it in this folder before building.
Use version 21, not 23: version 23 cannot sign in with EBS_TEST's older password type.
