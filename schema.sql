CREATE TABLE IF NOT EXISTS topics (
    slug text PRIMARY KEY,
    name text NOT NULL,
    release text NOT NULL,
    mapping_url text NOT NULL
);

CREATE TABLE IF NOT EXISTS topic_aliases (
    alias text NOT NULL,
    topic text NOT NULL REFERENCES topics,
    PRIMARY KEY (alias, topic)
);

CREATE TABLE IF NOT EXISTS icd11_terms (
    release text NOT NULL,
    key text NOT NULL,
    code text,
    title text NOT NULL,
    parent_key text,
    source_url text NOT NULL,
    PRIMARY KEY (release, key),
    UNIQUE (release, code),
    FOREIGN KEY (release, parent_key) REFERENCES icd11_terms,
    CHECK (code IS NULL OR code = key),
    CHECK (parent_key IS DISTINCT FROM key)
);

-- Chapter metadata is resolved from the WHO release referenced by each scope.
ALTER TABLE topics DROP COLUMN IF EXISTS chapter;
ALTER TABLE icd11_terms DROP COLUMN IF EXISTS chapter;
DROP TABLE IF EXISTS chapters;

CREATE TABLE IF NOT EXISTS topic_icd11_scopes (
    topic text PRIMARY KEY REFERENCES topics,
    release text NOT NULL,
    term_key text NOT NULL,
    FOREIGN KEY (release, term_key) REFERENCES icd11_terms
);

CREATE TABLE IF NOT EXISTS condition_icd11 (
    alias text NOT NULL,
    release text NOT NULL,
    term_key text NOT NULL,
    PRIMARY KEY (alias, release),
    FOREIGN KEY (release, term_key) REFERENCES icd11_terms
);

CREATE TABLE IF NOT EXISTS registries (
    slug text PRIMARY KEY,
    name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('trial_registry', 'quality_registry', 'aggregator')),
    geography text NOT NULL,
    description text NOT NULL,
    source_url text NOT NULL,
    catalog_url text NOT NULL,
    data_label text,
    data_url text,
    CHECK ((data_label IS NULL) = (data_url IS NULL))
);

CREATE TABLE IF NOT EXISTS registry_topics (
    registry text NOT NULL REFERENCES registries,
    topic text NOT NULL REFERENCES topics,
    source_url text NOT NULL,
    PRIMARY KEY (registry, topic)
);

CREATE TABLE IF NOT EXISTS registry_documents (
    registry text NOT NULL REFERENCES registries,
    key text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('article', 'annual_report', 'data_dictionary', 'funding', 'registry_overview', 'publication_index')),
    publication_year smallint,
    doi text,
    source_url text NOT NULL,
    summary text NOT NULL,
    PRIMARY KEY (registry, key)
);

CREATE TABLE IF NOT EXISTS registry_metrics (
    registry text NOT NULL,
    key text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('enrolment', 'coverage', 'data_collection', 'outcomes', 'budget', 'funding')),
    label text NOT NULL,
    value numeric NOT NULL CHECK (value >= 0),
    unit text NOT NULL,
    qualifier text NOT NULL DEFAULT 'exact' CHECK (qualifier IN ('exact', 'about', 'more_than', 'less_than', 'up_to')),
    reporting_period text NOT NULL,
    detail text NOT NULL,
    source_key text NOT NULL,
    locator text,
    PRIMARY KEY (registry, key),
    FOREIGN KEY (registry, source_key) REFERENCES registry_documents (registry, key)
);

CREATE TABLE IF NOT EXISTS registry_datapoints (
    registry text NOT NULL,
    key text NOT NULL,
    domain text NOT NULL,
    label text NOT NULL,
    detail text NOT NULL,
    source_key text NOT NULL,
    locator text,
    PRIMARY KEY (registry, key),
    FOREIGN KEY (registry, source_key) REFERENCES registry_documents (registry, key)
);

CREATE TABLE IF NOT EXISTS trials (
    nct_id text PRIMARY KEY CHECK (nct_id ~ '^NCT[0-9]{8}$'),
    title text NOT NULL,
    acronym text,
    status text NOT NULL,
    study_type text NOT NULL,
    phases text[] NOT NULL DEFAULT '{}',
    conditions text[] NOT NULL DEFAULT '{}',
    interventions text[] NOT NULL DEFAULT '{}',
    primary_endpoints text[] NOT NULL DEFAULT '{}',
    enrollment integer,
    start_date text,
    first_posted text,
    completion_date text,
    last_posted text,
    has_posted_results boolean NOT NULL DEFAULT false,
    registry text NOT NULL REFERENCES registries,
    source_url text NOT NULL
);

CREATE TABLE IF NOT EXISTS trial_identifiers (
    nct_id text NOT NULL REFERENCES trials,
    namespace text NOT NULL,
    identifier text NOT NULL,
    PRIMARY KEY (nct_id, namespace, identifier)
);
CREATE INDEX IF NOT EXISTS trial_identifier_lookup ON trial_identifiers (identifier);

CREATE TABLE IF NOT EXISTS trial_snapshots (
    nct_id text NOT NULL REFERENCES trials,
    payload_sha256 text NOT NULL,
    fetched_at timestamptz NOT NULL DEFAULT now(),
    payload jsonb NOT NULL,
    PRIMARY KEY (nct_id, payload_sha256)
);

CREATE OR REPLACE VIEW registered_condition_terms AS
    SELECT t.nct_id, c.original_term,
           lower(regexp_replace(btrim(c.original_term), '[[:space:]]+', ' ', 'g')) AS alias
    FROM trials t
    CROSS JOIN LATERAL unnest(t.conditions) AS c(original_term);

CREATE OR REPLACE VIEW trial_topics AS
    SELECT DISTINCT c.nct_id, a.topic
    FROM registered_condition_terms c
    JOIN topic_aliases a USING (alias);

CREATE OR REPLACE VIEW trial_icd11 AS
    SELECT DISTINCT c.nct_id, c.original_term, a.release, a.term_key
    FROM registered_condition_terms c
    JOIN condition_icd11 a USING (alias);

CREATE TABLE IF NOT EXISTS papers (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    doi text UNIQUE CHECK (doi = lower(doi) AND doi ~ '^10\.[0-9]{4,9}/[^[:space:]]+$'),
    pmid text UNIQUE CHECK (pmid ~ '^[0-9]+$'),
    title text NOT NULL,
    published text,
    journal text,
    metadata_url text NOT NULL,
    CHECK (doi IS NOT NULL OR pmid IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS trial_papers (
    nct_id text NOT NULL REFERENCES trials,
    paper_id bigint NOT NULL REFERENCES papers,
    role text NOT NULL CHECK (role IN ('rationale', 'design', 'primary_result', 'secondary_analysis',
        'follow_up', 'registry_background', 'registry_result', 'registry_reference', 'indexed_mention')),
    source_kind text NOT NULL CHECK (source_kind IN ('curated', 'registry', 'literature_index')),
    source_url text NOT NULL,
    note text,
    PRIMARY KEY (nct_id, paper_id, role, source_url)
);
CREATE INDEX IF NOT EXISTS trial_papers_by_paper ON trial_papers (paper_id, role, nct_id);

CREATE TABLE IF NOT EXISTS paper_citations (
    citing_paper bigint NOT NULL REFERENCES papers,
    cited_paper bigint NOT NULL REFERENCES papers,
    source_kind text NOT NULL CHECK (source_kind IN ('curated', 'crossref')),
    source_url text NOT NULL,
    PRIMARY KEY (citing_paper, cited_paper, source_kind, source_url),
    CHECK (citing_paper <> cited_paper)
);

CREATE TABLE IF NOT EXISTS paper_crossref (
    paper_id bigint PRIMARY KEY REFERENCES papers,
    cited_by integer CHECK (cited_by >= 0),
    reference_count integer CHECK (reference_count >= 0),
    issns text[] NOT NULL,
    checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS journal_impact_factors (
    journal text NOT NULL,
    impact_year smallint NOT NULL,
    issns text[] NOT NULL CHECK (cardinality(issns) > 0),
    impact_factor numeric NOT NULL CHECK (impact_factor >= 0),
    source_url text NOT NULL,
    PRIMARY KEY (journal, impact_year)
);

CREATE TABLE IF NOT EXISTS trial_reference_text (
    nct_id text NOT NULL REFERENCES trials,
    citation text NOT NULL,
    supplied_role text NOT NULL,
    PRIMARY KEY (nct_id, citation, supplied_role)
);

CREATE TABLE IF NOT EXISTS topic_papers (
    topic text NOT NULL REFERENCES topics,
    paper_id bigint NOT NULL REFERENCES papers,
    role text NOT NULL CHECK (role IN ('case_report', 'case_follow_up', 'registry_analysis')),
    source_url text NOT NULL,
    note text,
    PRIMARY KEY (topic, paper_id, role, source_url)
);

CREATE TABLE IF NOT EXISTS trial_assessments (
    nct_id text PRIMARY KEY REFERENCES trials,
    outcome text NOT NULL CHECK (outcome IN ('primary_met', 'primary_not_met', 'mixed', 'inconclusive')),
    finding text NOT NULL,
    source_url text NOT NULL
);

CREATE TABLE IF NOT EXISTS trial_registry_links (
    nct_id text NOT NULL REFERENCES trials,
    registry text NOT NULL REFERENCES registries,
    relation text NOT NULL CHECK (relation IN ('trial_platform', 'cross_registration')),
    source_url text NOT NULL,
    note text NOT NULL,
    PRIMARY KEY (nct_id, registry, relation)
);
