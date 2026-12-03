"""PostgreSQL persistence, imports and evidence queries."""

import hashlib
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

import sources

ROOT = Path(__file__).parent


def connect():
    dsn = os.environ.get("DATABASE_URL", "postgresql://circleback:circleback@localhost:5432/circleback")
    return psycopg.connect(dsn, row_factory=dict_row, connect_timeout=5)


def upsert(db, table, record, keys, update=True):
    columns = list(record)
    nonkeys = [column for column in columns if column not in keys]
    fields = sql.SQL(", ").join(map(sql.Identifier, columns))
    placeholders = sql.SQL(", ").join(map(sql.Placeholder, columns))
    conflict = sql.SQL(", ").join(map(sql.Identifier, keys))
    action = sql.SQL("NOTHING")
    if update and nonkeys:
        action = sql.SQL("UPDATE SET ") + sql.SQL(", ").join(
            sql.SQL("{0} = excluded.{0}").format(sql.Identifier(name)) for name in nonkeys)
    db.execute(sql.SQL("INSERT INTO {} ({}) VALUES ({}) ON CONFLICT ({}) DO {}").format(
        sql.Identifier(table), fields, placeholders, conflict, action), record)


def load_catalog(db, curated):
    for table, keys in (
        ("topics", ("slug",)),
        ("topic_aliases", ("alias", "topic")), ("registries", ("slug",)),
        ("icd11_terms", ("release", "key")),
        ("topic_icd11_scopes", ("topic",)),
        ("condition_icd11", ("alias", "release")),
        ("registry_topics", ("registry", "topic")),
        ("registry_documents", ("registry", "key")),
        ("registry_metrics", ("registry", "key")),
        ("registry_datapoints", ("registry", "key")),
        ("journal_impact_factors", ("journal", "impact_year")),
    ):
        for row in curated.get(table, []):
            if table in ("topics", "icd11_terms") and "chapter" in row:
                row = {key: value for key, value in row.items() if key != "chapter"}
            upsert(db, table, row, keys)


def init():
    curated = json.loads((ROOT / "curation.json").read_text())
    with connect() as db:
        lock_writes(db)
        db.execute((ROOT / "schema.sql").read_text())
        load_catalog(db, curated)


def lock_writes(db):
    # Keep reference reconciliation and DOI/PMID identity checks atomic across imports.
    db.execute("SELECT pg_advisory_xact_lock(1481469168)")


def put_paper(db, paper, *, preferred=False):
    matches = db.execute("SELECT * FROM papers WHERE doi = %s OR pmid = %s",
                         (paper["doi"], paper["pmid"])).fetchall()
    if len(matches) > 1:
        raise ValueError("The supplied DOI and PMID already identify different papers. Review the source identifiers.")
    if not matches:
        return db.execute("""
            INSERT INTO papers (doi, pmid, title, published, journal, metadata_url)
            VALUES (%(doi)s, %(pmid)s, %(title)s, %(published)s, %(journal)s, %(metadata_url)s)
            RETURNING id
        """, paper).fetchone()["id"]
    existing = matches[0]
    for id_type in ("doi", "pmid"):
        if paper[id_type] and existing[id_type] and paper[id_type] != existing[id_type]:
            raise ValueError(f"Conflicting {id_type.upper()} for an existing publication.")
    improve = preferred or ("/europepmc.org/" in paper["metadata_url"] and
                            "/pubmed.ncbi.nlm.nih.gov/" in existing["metadata_url"])
    db.execute("""
        UPDATE papers SET doi = coalesce(doi, %(doi)s), pmid = coalesce(pmid, %(pmid)s),
            title = CASE WHEN %(improve)s THEN %(title)s ELSE title END,
            published = CASE WHEN %(improve)s THEN coalesce(%(published)s, published)
                ELSE coalesce(published, %(published)s) END,
            journal = CASE WHEN %(improve)s THEN coalesce(%(journal)s, journal)
                ELSE coalesce(journal, %(journal)s) END,
            metadata_url = CASE WHEN %(improve)s THEN %(metadata_url)s ELSE metadata_url END
        WHERE id = %(id)s
    """, {**paper, "id": existing["id"], "improve": improve})
    return existing["id"]


def attach_trial(db, nct_id, paper_id, role, kind, url, note=None):
    upsert(db, "trial_papers", dict(nct_id=nct_id, paper_id=paper_id, role=role,
           source_kind=kind, source_url=url, note=note), ("nct_id", "paper_id", "role", "source_url"))


def import_trial(nct_id):
    if not sources.NCT.fullmatch(nct_id):
        raise ValueError("Enter an NCT identifier with eight digits.")
    record = sources.trial_record(nct_id)
    trial, identifiers, references, snapshot = sources.extract_trial(record)
    canonical = trial["nct_id"]
    pubmed_ids = [ref["pmid"] for ref in references if re.fullmatch(r"[0-9]+", ref.get("pmid", ""))]
    messages = []
    try:
        pmids = sources.papers_by_pmid(pubmed_ids)
    except sources.SourceError as error:
        messages.append(f"{error} Used available registry citations for publication metadata.")
        pmids = {}
    nct_ids = [identifier for namespace, identifier in identifiers if namespace == "NCT"]
    try:
        indexed = sources.indexed_papers(nct_ids)
    except sources.SourceError as error:
        messages.append(f"{error} Kept any previously indexed study mentions.")
        indexed = None
    digest = hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()
    with connect() as db:
        lock_writes(db)
        # Older concurrent fetches must not replace fresher registry data.
        current = db.execute("SELECT last_posted FROM trials WHERE nct_id = %s", (canonical,)).fetchone()
        if current and (current["last_posted"] or "") > (trial["last_posted"] or ""):
            return canonical, ["A newer registry revision is already present."]
        upsert(db, "trials", trial, ("nct_id",))
        upsert(db, "trial_snapshots", dict(nct_id=canonical, payload_sha256=digest, payload=Jsonb(snapshot)),
               ("nct_id", "payload_sha256"), update=False)
        db.execute("DELETE FROM trial_identifiers WHERE nct_id = %s", (canonical,))
        for namespace, identifier in identifiers:
            upsert(db, "trial_identifiers", dict(nct_id=canonical, namespace=namespace, identifier=identifier),
                   ("nct_id", "namespace", "identifier"))
        db.execute("DELETE FROM trial_papers WHERE nct_id = %s AND source_kind = 'registry'", (canonical,))
        db.execute("DELETE FROM trial_reference_text WHERE nct_id = %s", (canonical,))
        for ref in references:
            pmid = ref.get("pmid") if ref.get("pmid") in pubmed_ids else None
            citation = ref.get("citation")
            ref_type = ref.get("type", "UNKNOWN")
            if citation:
                upsert(db, "trial_reference_text", dict(nct_id=canonical, citation=citation, supplied_role=ref_type),
                       ("nct_id", "citation", "supplied_role"))
            paper = sources.publication(pmids.get(pmid, {}), pmid, citation)
            if paper:
                role = {"BACKGROUND": "registry_background", "RESULT": "registry_result",
                        "DERIVED": "indexed_mention"}.get(ref_type, "registry_reference")
                kind = "registry"
                try:
                    paper_id = put_paper(db, paper)
                    attach_trial(db, canonical, paper_id, role, kind, trial["source_url"] + "#publications",
                                 f"ClinicalTrials.gov reference designation: {ref_type}.")
                except ValueError as error:
                    messages.append(str(error))
        if indexed is not None:
            db.execute("DELETE FROM trial_papers WHERE nct_id = %s AND source_kind = 'literature_index'",
                       (canonical,))
        for item in indexed or []:
            paper = sources.publication(item)
            if paper:
                try:
                    paper_id = put_paper(db, paper)
                    attach_trial(db, canonical, paper_id, "indexed_mention", "literature_index",
                                 paper["metadata_url"], "Europe PMC indexed this publication for the study identifier.")
                except ValueError as error:
                    messages.append(str(error))
    return canonical, list(dict.fromkeys(messages))


def curate(path):
    curated = json.loads(Path(path).read_text())
    with connect() as db:
        lock_writes(db)
        load_catalog(db, curated)
        papers = {}
        for entry in curated.get("papers", []):
            paper = {key: entry.get(key) for key in ("doi", "pmid", "title", "published", "journal", "metadata_url")}
            paper["doi"] = sources.normalized_doi(paper["doi"])
            papers[entry["key"]] = put_paper(db, paper, preferred=True)
        for row in curated.get("trial_papers", []):
            attach_trial(db, row["nct_id"], papers[row["paper"]], row["role"], "curated",
                         row["source_url"], row.get("note"))
        for row in curated.get("paper_citations", []):
            upsert(db, "paper_citations", dict(
                citing_paper=papers[row["citing"]], cited_paper=papers[row["cited"]],
                source_kind="curated", source_url=row["source_url"],
            ), ("citing_paper", "cited_paper", "source_kind", "source_url"))
        for entry in curated.get("topic_papers", []):
            row = {key: value for key, value in entry.items() if key != "paper"}
            row["paper_id"] = papers[entry["paper"]]
            upsert(db, "topic_papers", row, ("topic", "paper_id", "role", "source_url"))
        for row in curated.get("trial_registry_links", []):
            upsert(db, "trial_registry_links", row, ("nct_id", "registry", "relation"))
        for row in curated.get("trial_assessments", []):
            upsert(db, "trial_assessments", row, ("nct_id",))


def catalog():
    with connect() as db:
        trials = db.execute("""
            SELECT t.nct_id, t.acronym, t.title, t.status, t.study_type, t.phases,
                   t.conditions, t.interventions, a.outcome,
                   ARRAY(SELECT topic FROM trial_topics tt WHERE tt.nct_id = t.nct_id ORDER BY topic) AS topics,
                   ARRAY(SELECT DISTINCT term_key FROM trial_icd11 icd
                         WHERE icd.nct_id = t.nct_id ORDER BY term_key) AS icd11_keys,
                   ARRAY(SELECT identifier FROM trial_identifiers i WHERE i.nct_id = t.nct_id) AS identifiers
            FROM trials t LEFT JOIN trial_assessments a USING (nct_id)
            ORDER BY t.start_date DESC NULLS LAST, t.nct_id
        """).fetchall()
        topics = db.execute("""
            SELECT t.*, s.term_key AS icd11_key
            FROM topics t
            LEFT JOIN topic_icd11_scopes s ON (s.topic, s.release) = (t.slug, t.release)
            ORDER BY t.name
        """).fetchall()
        registries = db.execute("""
            SELECT r.*, ARRAY(SELECT topic FROM registry_topics rt WHERE rt.registry = r.slug ORDER BY topic) AS topics
            FROM registries r ORDER BY r.kind, r.name
        """).fetchall()
        icd11 = db.execute("""
            SELECT key, code, release, title, parent_key, source_url
            FROM icd11_terms ORDER BY release, key
        """).fetchall()
    return dict(trials=trials, topics=topics, registries=registries, icd11=icd11)


def chapter_discovery():
    with connect() as db:
        scopes = db.execute("""
            SELECT s.topic, s.release, s.term_key
            FROM topic_icd11_scopes s JOIN topics t ON (s.topic, s.release) = (t.slug, t.release)
            ORDER BY s.topic
        """).fetchall()
    releases = {release: sources.who_mms_chapters(release) for release in {s["release"] for s in scopes}}
    chapters = {}
    for scope in scopes:
        by_key, by_number = releases[scope["release"]]
        chapter = by_number.get(by_key.get(scope["term_key"]))
        if chapter:
            chapters[scope["topic"]] = chapter
    return chapters


def registry_detail(slug):
    with connect() as db:
        registry = db.execute("""
            SELECT r.*, ARRAY(SELECT topic FROM registry_topics rt WHERE rt.registry = r.slug ORDER BY topic) AS topics
            FROM registries r
            WHERE r.slug = %s AND r.kind = 'quality_registry'
        """, (slug,)).fetchone()
        if not registry:
            return None
        documents = db.execute("""
            SELECT key, title, kind, publication_year, doi, source_url, summary
            FROM registry_documents WHERE registry = %s
            ORDER BY publication_year DESC NULLS LAST, title
        """, (slug,)).fetchall()
        metrics = db.execute("""
            SELECT m.kind, m.label, m.value::text AS value, m.unit, m.qualifier, m.reporting_period,
                   m.detail, m.locator, d.source_url, d.title AS source_title
            FROM registry_metrics m JOIN registry_documents d ON (m.registry, m.source_key) = (d.registry, d.key)
            WHERE m.registry = %s ORDER BY (m.kind <> 'enrolment'), m.kind, m.key
        """, (slug,)).fetchall()
        datapoints = db.execute("""
            SELECT p.domain, p.label, p.detail, p.locator, d.source_url, d.title AS source_title
            FROM registry_datapoints p JOIN registry_documents d ON (p.registry, p.source_key) = (d.registry, d.key)
            WHERE p.registry = %s ORDER BY p.domain, p.label
        """, (slug,)).fetchall()
    return dict(registry=registry, documents=documents, metrics=metrics, datapoints=datapoints)


def refresh_crossref(doi):
    work = sources.crossref_work(doi)
    publication = sources.crossref_paper(doi, work)
    if publication["doi"] != doi:
        raise sources.SourceError("Crossref returned a different DOI")
    references = sources.crossref_references(work, doi)
    with connect() as db:
        lock_writes(db)
        existing = db.execute("SELECT published FROM papers WHERE doi = %s", (doi,)).fetchone()
        previous = existing["published"] if existing else None
        deposited = publication["published"]
        # Deposits can list a later issue date than an already sourced online date.
        if previous and (not deposited or previous.startswith(deposited) or
                         (previous < deposited and not deposited.startswith(previous))):
            publication["published"] = previous
        paper_id = put_paper(db, publication, preferred=True)
        db.execute("DELETE FROM paper_citations WHERE citing_paper = %s AND source_kind = 'crossref'", (paper_id,))
        for reference in references:
            cited_id = put_paper(db, reference)
            upsert(db, "paper_citations", dict(
                citing_paper=paper_id, cited_paper=cited_id, source_kind="crossref",
                source_url=sources.crossref_url(doi),
            ), ("citing_paper", "cited_paper", "source_kind", "source_url"))
        db.execute("""
            INSERT INTO paper_crossref (paper_id, cited_by, reference_count, issns)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (paper_id) DO UPDATE SET cited_by = excluded.cited_by,
                reference_count = excluded.reference_count, issns = excluded.issns, checked_at = now()
        """, (paper_id, work.get("is-referenced-by-count"), work.get("references-count"), work.get("ISSN", [])))


def paper_evidence(paper_id):
    with connect() as db:
        initial = db.execute("""
            SELECT p.doi, p.pmid, c.checked_at > now() - interval '1 day' AS fresh
            FROM papers p LEFT JOIN paper_crossref c ON c.paper_id = p.id WHERE p.id = %s
        """, (paper_id,)).fetchone()
    if not initial:
        return None
    doi, pmid = initial["doi"], initial["pmid"]
    errors = {}
    with ThreadPoolExecutor(max_workers=2) as workers:
        watch = workers.submit(sources.retraction_watch, doi, pmid)
        if doi and not initial["fresh"]:
            try:
                refresh_crossref(doi)
            except sources.SourceError as error:
                errors["crossref"] = str(error)
        try:
            notices = watch.result()
        except sources.SourceError as error:
            errors["retraction_watch"] = str(error)
            notices = {"checked_at": None, "notices": [], "source_url": sources.RETRACTION_WATCH_INFO}
    with connect() as db:
        paper = db.execute("SELECT * FROM papers WHERE id = %s", (paper_id,)).fetchone()
        metrics = db.execute("""
            SELECT cited_by, reference_count, to_json(checked_at) #>> '{}' AS checked_at
            FROM paper_crossref WHERE paper_id = %s
        """, (paper_id,)).fetchone()
        impact = db.execute("""
            SELECT j.journal, j.impact_year, j.impact_factor::text AS impact_factor, j.source_url
            FROM journal_impact_factors j JOIN paper_crossref c ON j.issns && c.issns
            WHERE c.paper_id = %s ORDER BY j.impact_year DESC, j.journal LIMIT 1
        """, (paper_id,)).fetchone()
        citations = db.execute("""
            SELECT p.*, jsonb_agg(jsonb_build_object('kind', c.source_kind, 'url', c.source_url)
                                  ORDER BY c.source_kind DESC, c.source_url) AS sources
            FROM paper_citations c JOIN papers p ON p.id = c.cited_paper
            WHERE c.citing_paper = %s
            GROUP BY p.id
            ORDER BY bool_or(c.source_kind = 'curated') DESC, p.published DESC NULLS LAST, p.title
        """, (paper_id,)).fetchall()
    return dict(paper=paper, crossref=metrics, crossref_url=sources.crossref_url(doi) if doi else None,
                impact=impact, integrity=notices, citations=citations, errors=errors)


def trial_detail(nct_id):
    with connect() as db:
        trial = db.execute("""
            SELECT t.*, a.outcome, a.finding, a.source_url AS assessment_url
            FROM trials t LEFT JOIN trial_assessments a USING (nct_id) WHERE t.nct_id = %s
        """, (nct_id,)).fetchone()
        if not trial:
            return None
        trial["milestone_types"] = db.execute("""
            SELECT payload #>> '{protocolSection,statusModule,startDateStruct,type}' AS start_date,
                   payload #>> '{protocolSection,statusModule,completionDateStruct,type}' AS completion_date
            FROM trial_snapshots WHERE nct_id = %s ORDER BY fetched_at DESC LIMIT 1
        """, (nct_id,)).fetchone() or {}
        trial["topics"] = [row["topic"] for row in db.execute(
            "SELECT topic FROM trial_topics WHERE nct_id = %s ORDER BY topic", (nct_id,))]
        trial["icd11"] = db.execute("""
            SELECT oi.original_term, t.code, t.title, t.release, t.source_url
            FROM trial_icd11 oi JOIN icd11_terms t ON (oi.release, oi.term_key) = (t.release, t.key)
            WHERE oi.nct_id = %s AND t.code IS NOT NULL
            ORDER BY oi.original_term, t.release, t.code
        """, (nct_id,)).fetchall()
        trial["identifiers"] = db.execute(
            "SELECT namespace, identifier FROM trial_identifiers WHERE nct_id = %s ORDER BY namespace, identifier",
            (nct_id,)).fetchall()
        paper_rows = db.execute("""
            SELECT p.*, l.role, l.source_kind, l.source_url, l.note FROM trial_papers l
            JOIN papers p ON p.id = l.paper_id WHERE l.nct_id = %s
            ORDER BY p.published DESC NULLS LAST, p.title, l.role, l.source_url
        """, (nct_id,)).fetchall()
        paper_ids = list({row["id"] for row in paper_rows})
        citations = db.execute("""
            SELECT DISTINCT citing_paper, cited_paper
            FROM paper_citations
            WHERE citing_paper = ANY(%s) AND cited_paper = ANY(%s)
        """, (paper_ids, paper_ids)).fetchall()
        unresolved = db.execute("""
            SELECT citation, supplied_role FROM trial_reference_text WHERE nct_id = %s
            ORDER BY supplied_role, citation
        """, (nct_id,)).fetchall()
        cases = db.execute("""
            SELECT DISTINCT p.*, l.role, l.source_url, l.note, l.topic
            FROM topic_papers l JOIN papers p ON p.id = l.paper_id
            JOIN trial_topics tt ON tt.topic = l.topic WHERE tt.nct_id = %s
            ORDER BY p.published DESC NULLS LAST, p.title
        """, (nct_id,)).fetchall()
        registries = db.execute("""
            SELECT r.slug, r.name, l.relation, l.source_url, l.note
            FROM trial_registry_links l JOIN registries r ON r.slug = l.registry
            WHERE l.nct_id = %s ORDER BY l.relation, r.name
        """, (nct_id,)).fetchall()
        comparisons = db.execute("""
            SELECT t.nct_id, t.acronym, t.title, t.status, t.study_type, t.start_date,
                   t.conditions, t.interventions, t.primary_endpoints, a.outcome, a.finding,
                   a.source_url AS assessment_url, t.source_url,
                   COALESCE(overlap.links, '[]'::jsonb) AS links
            FROM trials anchor
            JOIN trials t ON t.nct_id <> anchor.nct_id
            JOIN trial_assessments a ON a.nct_id = t.nct_id AND a.outcome = 'primary_not_met'
            LEFT JOIN LATERAL (
                SELECT jsonb_agg(DISTINCT jsonb_build_object(
                    'title', p.title, 'doi', p.doi, 'source_url', anchor_link.source_url,
                    'prior_source_url', prior_link.source_url,
                    'relationship', CASE WHEN prior_link.role = 'primary_result'
                        THEN 'prior_result_cited' ELSE 'shared_background' END)) AS links
                FROM trial_papers anchor_link
                JOIN trial_papers prior_link ON prior_link.paper_id = anchor_link.paper_id AND prior_link.nct_id = t.nct_id
                JOIN papers p ON p.id = anchor_link.paper_id
                WHERE anchor_link.nct_id = anchor.nct_id
                  AND anchor_link.role IN ('rationale', 'registry_background')
                  AND prior_link.role IN ('rationale', 'registry_background', 'primary_result')
            ) overlap ON true
            WHERE anchor.nct_id = %s AND (overlap.links IS NOT NULL OR EXISTS (
                SELECT 1 FROM trial_topics x JOIN trial_topics y ON y.topic = x.topic
                WHERE x.nct_id = anchor.nct_id AND y.nct_id = t.nct_id
            ))
            AND t.start_date < anchor.start_date
            ORDER BY (overlap.links IS NULL), t.start_date DESC, t.nct_id
        """, (nct_id,)).fetchall()
    return dict(trial=trial, papers=paper_rows, references=unresolved, cases=cases,
                comparisons=comparisons, registry_links=registries, citations=citations)
