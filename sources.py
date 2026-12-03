"""Public source access and normalization."""

import csv
import json
import re
from functools import lru_cache
from html import unescape
from io import BytesIO, TextIOWrapper
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode
from urllib.request import Request, urlopen
from zipfile import BadZipFile, ZipFile

CTG = "https://clinicaltrials.gov"
EUROPE_PMC = "https://www.ebi.ac.uk/europepmc/webservices/rest"
CROSSREF = "https://api.crossref.org"
WHO_RELEASE_FILES = "https://icdcdn.who.int/static/releasefiles"
NCT = re.compile(r"NCT[0-9]{8}")
DOI = re.compile(r"10\.[0-9]{4,9}/[^\s]+", re.I)
CITATION_DOI = re.compile(r"\bdoi:\s*(10\.[0-9]{4,9}/[^\s]+)", re.I)


class SourceError(Exception):
    def __init__(self, label, status=None):
        super().__init__(f"{label} returned HTTP {status}." if status else f"{label} is unavailable.")
        self.status = status


def get_json(url, *, label, params=None, timeout=12):
    if params:
        url += "?" + urlencode(params)
    request = Request(url, headers={"Accept": "application/json", "User-Agent": "Circleback/0.1"})
    try:
        with urlopen(request, timeout=timeout) as response:
            return json.load(response)
    except HTTPError as error:
        raise SourceError(label, error.code) from error
    except (URLError, TimeoutError, ValueError) as error:
        raise SourceError(label) from error


@lru_cache(maxsize=4)
def who_mms_chapters(release):
    """Look up chapter membership and labels from a versioned WHO MMS export."""
    label = "WHO ICD-11 MMS chapter lookup"
    if not re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", release):
        raise SourceError(label)
    tabulation = "SimpleTabulation-ICD-11-MMS-en"
    url = f"{WHO_RELEASE_FILES}/{release}/{tabulation}.zip"
    browser = f"https://icd.who.int/browse/{release}/mms/en"
    keys = {}
    chapters = {}
    try:
        with urlopen(url, timeout=8) as response:
            archive = BytesIO(response.read())
        with ZipFile(archive) as release_files, release_files.open(f"{tabulation}.txt") as raw:
            rows = csv.DictReader(TextIOWrapper(raw, encoding="utf-8-sig", newline=""), delimiter="\t")
            for row in rows:
                number = row["ChapterNo"]
                if row["ClassKind"] == "chapter" and number:
                    fragment = row["Linearization URI"].rsplit("/", 1)[-1]
                    chapters[number] = {
                        "chapter": number, "title": row["Title"], "release": release,
                        "source_url": f"{browser}#{quote(fragment, safe='')}",
                    }
                elif number and (key := row["Code"] or row["BlockId"]):
                    keys[key] = number
    except HTTPError as error:
        raise SourceError(label, error.code) from error
    except (URLError, TimeoutError, BadZipFile, KeyError, ValueError, csv.Error) as error:
        raise SourceError(label) from error
    if not chapters:
        raise SourceError(label)
    return keys, chapters


def normalized_doi(value):
    if not value:
        return None
    value = re.sub(r"^(?:doi:\s*|https?://(?:dx\.)?doi\.org/)", "", value.strip(), flags=re.I)
    value = unquote(value).lower()
    return value if DOI.fullmatch(value) else None


def trial_record(nct_id):
    return get_json(f"{CTG}/api/v2/studies/{nct_id}", label="ClinicalTrials.gov")


def literature_search(query, size=25):
    data = get_json(f"{EUROPE_PMC}/search", label="Europe PMC", timeout=18, params={
        "query": query, "format": "json", "resultType": "lite", "pageSize": size,
    })
    return data.get("resultList", {}).get("result", [])


def papers_by_pmid(pmids):
    matches = {}
    unique_ids = sorted(set(pmids))
    for start in range(0, len(unique_ids), 25):
        batch = unique_ids[start:start + 25]
        query = "SRC:MED AND (" + " OR ".join(f"EXT_ID:{pmid}" for pmid in batch) + ")"
        matches.update({str(item["pmid"]): item for item in literature_search(query, len(batch))
                        if str(item.get("pmid", "")) in batch})
    return matches


def indexed_papers(nct_ids):
    query = "SRC:MED AND (" + " OR ".join(f"ACCESSION_ID:{nct_id}" for nct_id in nct_ids) + ")"
    return literature_search(query)


def crossref_paper(doi):
    data = get_json(f"{CROSSREF}/works/{quote(doi, safe='')}", label="Crossref")["message"]
    return {
        "doi": normalized_doi(data["DOI"]),
        "pmid": None,
        "title": unescape((data.get("title") or [doi])[0]),
        "published": "-".join(f"{part:02}" for part in data.get("published", {}).get("date-parts", [[]])[0]) or None,
        "journal": (data.get("container-title") or [None])[0],
        "metadata_url": f"https://doi.org/{quote(doi, safe='/')}",
    }


def extract_trial(record):
    protocol = record["protocolSection"]
    ident = protocol["identificationModule"]
    nct_id = ident["nctId"]
    status = protocol["statusModule"]
    design = protocol.get("designModule", {})
    dates = ["startDateStruct", "studyFirstPostDateStruct", "completionDateStruct", "lastUpdatePostDateStruct"]
    study = {
        "nct_id": nct_id,
        "title": ident["briefTitle"],
        "acronym": ident.get("acronym"),
        "status": status["overallStatus"],
        "study_type": design.get("studyType", "UNKNOWN"),
        "phases": design.get("phases", []),
        "conditions": protocol.get("conditionsModule", {}).get("conditions", []),
        "interventions": [item["name"] for item in
                          protocol.get("armsInterventionsModule", {}).get("interventions", [])],
        "primary_endpoints": list(dict.fromkeys(
            item["measure"] for item in protocol.get("outcomesModule", {}).get("primaryOutcomes", []))),
        "enrollment": design.get("enrollmentInfo", {}).get("count"),
        "registry": "clinicaltrials-gov",
        "source_url": f"{CTG}/study/{nct_id}",
        "has_posted_results": bool(record.get("hasResults")),
    }
    for column, source in zip(("start_date", "first_posted", "completion_date", "last_posted"), dates):
        study[column] = status.get(source, {}).get("date")
    identifiers = [("NCT", nct_id)]
    identifiers.extend(("NCT", alias) for alias in ident.get("nctIdAliases", []) if NCT.fullmatch(alias))
    for item in ident.get("secondaryIdInfos", []):
        if item.get("id"):
            identifiers.append((item.get("type", "OTHER"), item["id"]))
    safe_protocol = {key: value for key, value in protocol.items() if key != "contactsLocationsModule"}
    snapshot = {**record, "protocolSection": safe_protocol}
    return study, identifiers, protocol.get("referencesModule", {}).get("references", []), snapshot


def publication(item, pmid=None, citation=None):
    pmid = str(item.get("pmid") or pmid or "") or None
    candidate = CITATION_DOI.search(citation or "")
    doi = normalized_doi(item.get("doi") or (candidate.group(1).rstrip(".,") if candidate else None))
    if not doi and not pmid:
        return None
    return {
        "doi": doi,
        "pmid": pmid,
        "title": unescape(item.get("title") or citation or f"PubMed {pmid}"),
        "published": item.get("firstPublicationDate") or item.get("pubYear"),
        "journal": item.get("journalTitle") or item.get("journalInfo", {}).get("journal", {}).get("title"),
        "metadata_url": (f"https://europepmc.org/article/MED/{pmid}" if item.get("pmid") else
                         f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/" if pmid else
                         f"https://doi.org/{quote(doi, safe='/')}"),
    }
