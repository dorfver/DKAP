# DK AP portal v48b - customs reader (ICEGATE Bill of Entry / Shipping Bill PDFs -> JSON). Internal service: the portal container
# calls http://customs-reader:8090 on the compose network; no port is published on the server. Uses about 100-300 MB of memory.
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PORT=8090 CUSTOMS_CONFIG_DIR=/srv/config
# pypdf pinned to the version the reader was validated with (774 BOEs, 16 shipping bills, 11-Dec-2026)
RUN pip install --no-cache-dir pypdf==7.1.1
WORKDIR /srv
COPY app/ ./app/
COPY config/ ./config/
COPY test/ ./test/
RUN python -m unittest discover -s test -v
USER nobody
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8090/health',timeout=4).status==200 else 1)"
CMD ["python", "app/server.py"]
