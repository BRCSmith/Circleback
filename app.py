"""Run Circleback, import trial records, or load reviewed source links."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import re
from urllib.parse import urlsplit

import psycopg

import data
import sources

LOG = logging.getLogger(__name__)
DEMO_TRIALS = (
    "NCT04435626", "NCT00094302", "NCT01920711", "NCT07493590",
    "NCT07351864", "NCT02901184", "NCT02489318", "NCT03624660",
)
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}


class Handler(BaseHTTPRequestHandler):
    def respond(self, status, payload, content_type="application/json; charset=utf-8"):
        if not isinstance(payload, bytes):
            payload = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path in STATIC:
            filename, content_type = STATIC[path]
            self.respond(200, (data.ROOT / "static" / filename).read_bytes(), content_type)
            return
        try:
            if path == "/api/catalog":
                self.respond(200, data.catalog())
                return
            if path == "/api/icd11/chapters":
                try:
                    self.respond(200, data.chapter_discovery())
                except sources.SourceError as error:
                    self.respond(503, {"error": str(error)})
                return
            if path.startswith("/api/registries/"):
                slug = path.removeprefix("/api/registries/")
                detail = data.registry_detail(slug)
                self.respond(200, detail) if detail else self.respond(404, {"error": "Clinical quality registry not found."})
                return
            paper = re.fullmatch(r"/api/papers/([0-9]{1,18})/evidence", path)
            if paper:
                detail = data.paper_evidence(int(paper.group(1)))
                self.respond(200, detail) if detail else self.respond(404, {"error": "Paper not found."})
                return
            nct_id = path.removeprefix("/api/trials/")
            if path.startswith("/api/trials/") and sources.NCT.fullmatch(nct_id):
                detail = data.trial_detail(nct_id)
                self.respond(200, detail) if detail else self.respond(404, {"error": "Import this trial first."})
                return
        except psycopg.Error:
            LOG.exception("Database read failed")
            self.respond(503, {"error": "The evidence database is unavailable."})
            return
        self.respond(404, {"error": "This page does not exist."})

    def do_POST(self):
        if self.path != "/api/import":
            self.respond(404, {"error": "This page does not exist."})
            return
        if self.headers.get("Sec-Fetch-Site") == "cross-site" or self.headers.get_content_type() != "application/json":
            self.respond(415, {"error": "Send a same-site JSON request."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 1024:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            nct_id = body.get("nct_id") if isinstance(body, dict) else None
            if not isinstance(nct_id, str) or not sources.NCT.fullmatch(nct_id):
                raise ValueError
        except (ValueError, UnicodeDecodeError):
            self.respond(400, {"error": "Enter an NCT identifier with eight digits."})
            return
        try:
            canonical, messages = data.import_trial(nct_id)
            self.respond(200, {"nct_id": canonical, "messages": messages})
        except sources.SourceError as error:
            if error.status == 404:
                self.respond(404, {"error": "ClinicalTrials.gov did not find that study."})
            else:
                self.respond(502, {"error": str(error)})
        except psycopg.Error:
            LOG.exception("Database import failed")
            self.respond(503, {"error": "The evidence database is unavailable."})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init", help="Create tables and load the starter registry directory")
    commands.add_parser("demo", help="Import the example heart failure and prostate cancer studies")
    importer = commands.add_parser("import", help="Import or refresh ClinicalTrials.gov records")
    importer.add_argument("nct_ids", nargs="+", type=str.upper)
    curator = commands.add_parser("curate", help="Load a JSON file of reviewed evidence and mappings")
    curator.add_argument("path")
    doi = commands.add_parser("doi", help="Add paper metadata for a DOI through Crossref")
    doi.add_argument("value")
    serve = commands.add_parser("serve", help="Start the local web interface")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=3000)
    args = parser.parse_args()

    try:
        if args.command == "init":
            data.init()
        elif args.command in ("import", "demo"):
            if args.command == "demo":
                data.init()
                with ThreadPoolExecutor(max_workers=3) as workers:
                    imported = list(workers.map(data.import_trial, DEMO_TRIALS))
                data.curate(data.ROOT / "curation.json")
            else:
                imported = [data.import_trial(nct_id) for nct_id in args.nct_ids]
            for nct_id, messages in imported:
                print(nct_id, *messages, sep="\n")
        elif args.command == "curate":
            data.curate(args.path)
        elif args.command == "doi":
            normalized = sources.normalized_doi(args.value)
            if not normalized:
                raise ValueError("Enter a valid DOI.")
            paper = sources.crossref_paper(normalized)
            with data.connect() as db:
                data.lock_writes(db)
                data.put_paper(db, paper)
            print(paper["title"])
        elif args.command == "serve":
            with ThreadingHTTPServer((args.host, args.port), Handler) as server:
                server.serve_forever()
    except (ValueError, sources.SourceError, psycopg.Error) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
