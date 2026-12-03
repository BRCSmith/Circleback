# Circleback

Circleback is a PostgreSQL-backed prototype for tracing clinical research from trial rationale through registered studies, primary publications, secondary analyses, published cases and disease registry data.

## Run locally

Use Python 3.10+ and PostgreSQL. The supplied Compose file starts a development database on loopback. An existing PostgreSQL database works with the same commands when `DATABASE_URL` points to it.

```sh
docker compose up -d --wait
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
python app.py demo
python app.py serve
```

Open `http://127.0.0.1:3000`. The demo imports public study records from ClinicalTrials.gov, queries Europe PMC for publication metadata and loads reviewed links from `curation.json`. It can be rerun to refresh the study records. For an empty trial workspace with the starter registry directory, run `python app.py init` instead of `demo`.

```sh
python app.py import NCT04435626 NCT02901184
python app.py doi https://doi.org/10.1056/NEJMoa2407107
python app.py curate path/to/reviewed-evidence.json
```

The browser also imports or refreshes a study by NCT ID. Crossref's DOI command loads publication metadata. Connect papers and trial assessments to reviewed sources with a curation file. Use the structures in `curation.json` as examples. Entries may specify only the top-level arrays they use. Trials and topics must exist before a curation file links them. Reuse the same source URL when correcting a reviewed link.

## What to explore

- **FINEARTS-HF** shows the design rationale, primary publication and two secondary analyses. Its prior-trial view shows cited results from TOPCAT and PARAGON-HF and the CHARM-Preserved paper shared with PARAGON-HF.
- **Evidence timeline** places the trial's registry milestones and linked publications in chronological order. Select a paper and follow its cited work to add earlier publications to the timeline. Estimation labels and the precision of the source date are retained. The FINEARTS-HF design paper → TOPCAT → RALES is a trace to try.
- **CAPTURE-HFpEF** shows a planned observational study. **SPIRRIT-HFpEF** shows an interventional study with a reviewed SwedeHF platform link and a separate CTIS record.
- **Registry directory** starts with eight sources. Its chapter filter groups disease-specific registries using the chapter membership of their ICD-11 MMS scopes.
- **ICD-11 search** works in the trial explorer and the registry directory. Try `2C82` for malignant neoplasms of the prostate or `BD11.0` for heart failure with preserved ejection fraction. Chapter filters are available in the directory for discovery. Code searches include mapped descendants. A broader registry scope is labelled when a specific code falls within it. Trial profiles show the original registered conditions alongside their mappings.
- **Clinical quality registry profiles** are linked from the directory and relevant trial pages. Profiles include selected publications, documented collection fields, funding disclosures and published metrics. Each figure carries its reporting period, qualifier and source. Enrolment, cumulative registrations and cohorts from individual analyses have distinct labels. The budget section shows operating budgets and other disclosed funding under distinct labels.

## Evidence and coverage

- The study record retains registry status, reported enrollment, endpoints and registry update date. A separate reviewed assessment cites the primary publication. Missing results and administrative changes have no inferred endpoint outcome.
- A trial-to-paper edge stores the publication, its role and the evidence URL. Europe PMC identifier matches and registry reference labels are shown as leads. For example, a registry can label an article about a different study as a result. DOI and PMID values are deduplicated, and conflicting identifiers are reported for review.
- The prior-trial query finds earlier-starting studies with a reviewed primary-endpoint miss. It shows direct citation of prior results, shared background papers, and matches based only on a curated condition. For partial dates, comparisons use the precision as registered. Cite dates and use the comparison to inspect study design. A cited paper may have been discussed in a design publication written after the trial began.
- Clinical cases are public publication metadata mapped by topic. A case report in the same condition supplies clinical context. The example follow-up publications are analyses of trial data, including a long-term projection with the evidence type shown.
- ClinicalTrials.gov is the only automated trial feed. Literature discovery by NCT accession is bounded to 25 indexed results per import, plus the references supplied in the trial record. Other trial and quality registries have directory links and selected reviewed links. Topic mappings, cases and endpoint assessments are curated. Public reports can be located through registry links.
- ICD-11 terms, hierarchies and condition aliases are curated from WHO MMS 2026-01. Aliases match the registered condition text after case and whitespace normalisation. A general term such as “Prostate Cancer” maps to `2C82`, and a documented adenocarcinoma term maps to `2C82.0`. Plain parent categories represent the documented level of detail. Update the PostgreSQL schema and bundled mappings for an existing workspace with `python app.py init`.
- The chapter filter calls `GET /api/icd11/chapters`. The server looks up chapter titles, links and membership in the public WHO MMS export for each mapped release and caches them in memory. Disease-code search uses PostgreSQL and remains available during a chapter lookup outage.
- The timeline supplements reviewed citation edges with up to 250 DOI-bearing references deposited in Crossref per selected paper. Crossref's cited-by count covers its deposited inbound references, and the snapshot is refreshed on demand after one day. Retraction Watch is checked by DOI and PMID against its public CSV, cached in memory for the UTC date of retrieval. Matched notices retain their dates and sources. The separately labelled Journal Impact Factor is a journal-level metric for a specific reporting year. The starter disclosures cover the New England Journal of Medicine, the European Journal of Heart Failure and JAMA Cardiology.
- The database is scoped to public study, publication and registry metadata. It has no patient-level records. The development server is designed for local use or an authenticated personal preview.

## Public sources

- [ClinicalTrials.gov API](https://clinicaltrials.gov/data-api/api) and [data-use terms](https://clinicaltrials.gov/about-site/terms-conditions)
- [Europe PMC REST service](https://europepmc.org/RestfulWebService) and [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/)
- [WHO primary trial registries](https://www.who.int/tools/clinical-trials-registry-platform/network/primary-registries) and [ICD-11 MMS](https://icd.who.int/browse/2026-01/mms/en)
- [Australian Register of Clinical Registries](https://www.safetyandquality.gov.au/data-and-measurement/clinical-quality-registries/australian-register-clinical-registries)
