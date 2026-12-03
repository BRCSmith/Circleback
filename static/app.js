"use strict";

const main = document.querySelector("#main");
const sidebar = document.querySelector("#sidebar");
const search = document.querySelector("#search");
const trialList = document.querySelector("#trial-list");
const importStatus = document.querySelector("#import-status");
const importButton = document.querySelector("#import-button");
let catalog;
let requestNumber = 0;
let directoryChapter = "";
let directoryKind = "";
let directoryQuery = "";
let chapterLookup = new Map();
let chapterLookupPending = true;
let importing = false;
let timelineState;

const labels = {
  primary_met: "Primary endpoint met",
  primary_not_met: "Primary endpoint not met",
  mixed: "Mixed primary outcome",
  inconclusive: "Inconclusive primary outcome",
  rationale: "Prior research",
  design: "Study design",
  primary_result: "Primary results",
  secondary_analysis: "Secondary analysis",
  follow_up: "Follow-up study",
  registry_background: "Registry-listed background",
  registry_result: "Registry-labeled result",
  registry_reference: "Registry-listed reference",
  indexed_mention: "Indexed study mention",
  case_report: "Published case report",
  case_follow_up: "Published case follow-up",
  registry_analysis: "Registry analysis",
  trial_registry: "Trial registry",
  quality_registry: "Clinical quality registry",
  aggregator: "Registry aggregator",
  trial_platform: "Trial platform",
  cross_registration: "Cross-registration",
};
const tabNames = {
  overview: "Overview",
  timeline: "Evidence timeline",
  publications: "Publications",
  comparisons: "Prior trials",
  "cases-follow-up": "Cases & follow-up",
};
const archived = new Set(["COMPLETED", "TERMINATED", "WITHDRAWN", "SUSPENDED"]);
const upcoming = new Set(["NOT_YET_RECRUITING", "RECRUITING", "ENROLLING_BY_INVITATION", "ACTIVE_NOT_RECRUITING"]);
const sourceLabels = {curated: "Reviewed source", registry: "Registry reference", literature_index: "Literature index"};

function escape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function words(value) {
  if (/^PHASE[1-4]$/.test(value)) return "Phase " + value.at(-1);
  return String(value ?? "").toLowerCase().replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
}

function label(value) {
  return labels[value] || words(value);
}

function sourceLink(url, text) {
  if (!url) return "";
  try {
    if (!["https:", "http:"].includes(new URL(url).protocol)) return "";
  } catch {
    return "";
  }
  return `<a class="source-link" href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(text)} <span class="external-arrow" aria-hidden="true"></span></a>`;
}

function doiUrl(doi) {
  return doi ? "https://doi.org/" + doi.split("/").map(encodeURIComponent).join("/") : "";
}

function chip(text, tone = "") {
  return `<span class="chip ${tone}">${escape(text)}</span>`;
}

function heading(title, detail = "") {
  return `<div class="section-heading"><h2>${escape(title)}</h2>${detail ? `<p>${escape(detail)}</p>` : ""}</div>`;
}

function trialsPath(nct, tab = "overview") {
  return `#trials/${nct}${tab === "overview" ? "" : "/" + tab}`;
}

function registryPath(slug) {
  return `#registries/${encodeURIComponent(slug)}`;
}

function route() {
  const [area, record, tab] = location.hash.slice(1).split("/");
  return {
    area: area === "registries" ? "registries" : "trials",
    trial: /^NCT\d{8}$/.test(record) ? record : null,
    registry: area === "registries" && /^[a-z0-9-]+$/.test(record) ? record : null,
    tab: Object.hasOwn(tabNames, tab) ? tab : "overview",
  };
}

async function request(path, options) {
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "The request could not be completed.");
  return body;
}

function trialName(trial) {
  return trial.acronym || trial.title;
}

function defaultTrial() {
  return catalog.trials.find((trial) => trial.nct_id === "NCT04435626") || catalog.trials[0];
}

function icdQuery(query) {
  const value = query.trim().toUpperCase().replace(/^ICD-?11\s+/, "");
  return /^[A-Z0-9][A-Z]\d[A-Z0-9](?:\.[A-Z0-9]+)?$/.test(value) ? value : "";
}

function icdAncestors(term) {
  const ancestors = new Set();
  for (let current = term; current && !ancestors.has(current.key);) {
    ancestors.add(current.key);
    current = catalog.icd11.find((item) => item.release === current.release && item.key === current.parent_key);
  }
  return ancestors;
}

function icdSearch(code) {
  return catalog.icd11.filter((term) => icdAncestors(term).has(code));
}

function renderSidebar(selected) {
  const query = search.value.trim().toLowerCase();
  const code = icdQuery(query);
  const matchingKeys = new Set(code ? icdSearch(code).map((term) => term.key) : []);
  const results = catalog.trials.filter((trial) => {
    if (code) return trial.icd11_keys.some((key) => matchingKeys.has(key));
    const topics = currentTopics(trial).map((topic) => topic.name);
    const titles = catalog.icd11.filter((term) => trial.icd11_keys.includes(term.key)).map((term) => term.title);
    return [trial.nct_id, trial.title, trial.acronym, ...trial.conditions, ...trial.interventions,
      ...trial.identifiers, ...topics, ...titles]
      .some((term) => term && term.toLowerCase().includes(query));
  });
  if (code) results.sort((left, right) => Number(right.icd11_keys.includes(code)) - Number(left.icd11_keys.includes(code)));
  const groups = [
    ["Upcoming & active", results.filter((trial) => upcoming.has(trial.status))],
    ["Past studies", results.filter((trial) => archived.has(trial.status))],
    ["Other status", results.filter((trial) => !upcoming.has(trial.status) && !archived.has(trial.status))],
  ];
  trialList.innerHTML = groups.filter(([, items]) => items.length).map(([group, items]) => `
    <section class="sidebar-group"><h2>${group} <span>${items.length}</span></h2>
      ${items.map((trial) => `<a class="trial-item" ${trial.nct_id === selected ? 'aria-current="page"' : ""}
        href="${trialsPath(trial.nct_id)}"><span class="trial-name">${escape(trialName(trial))}</span>
        <span class="trial-item-meta">${escape(trial.nct_id)} <span aria-hidden="true">·</span> ${escape(words(trial.status))}</span></a>`).join("")}
    </section>`).join("") || '<p class="empty muted">No matching studies in the workspace.</p>';
}

function currentTopics(trial) {
  return catalog.topics.filter((topic) => trial.topics.includes(topic.slug));
}

function facts(trial) {
  const stage = trial.phases.map(words).join(", ") || words(trial.study_type);
  const cells = [
    ["Study design", stage],
    ["Registry enrollment", trial.enrollment != null ? new Intl.NumberFormat("en-AU").format(trial.enrollment) : "Unspecified"],
    ["Start date", trial.start_date || "Unspecified"],
    ["Registry results", trial.has_posted_results ? "Posted" : "No results posted"],
  ];
  return `<dl class="facts">${cells.map(([term, value]) =>
    `<div><dt>${escape(term)}</dt><dd>${escape(value)}</dd></div>`).join("")}</dl>`;
}

function assessment(trial) {
  if (!trial.outcome) return "";
  const tone = trial.outcome === "primary_met" ? "positive" : "attention";
  return `<div class="assessment ${tone}"><span class="result-symbol" aria-hidden="true">${tone === "positive" ? "✓" : "–"}</span>
    <div><strong>${escape(label(trial.outcome))}</strong><p>${escape(trial.finding)}</p></div>
    ${sourceLink(trial.assessment_url, "Primary publication")}</div>`;
}

function paperCard(paper, extra = []) {
  return `<article class="paper-card"><div class="paper-meta">${chip(label(paper.role), paper.source_kind === "curated" ? "sage" : "")}
    <span>${escape([paper.published?.slice(0, 4), paper.journal].filter(Boolean).join(" · "))}</span></div>
    <h3>${escape(paper.title)}</h3>
    ${paper.note ? `<p>${escape(paper.note)}</p>` : ""}
    <div class="link-row">${sourceLink(doiUrl(paper.doi) || paper.metadata_url, paper.doi ? `DOI ${paper.doi}` : "Publication record")}
      ${sourceLink(paper.source_url, sourceLabels[paper.source_kind] || "Evidence source")}
      ${extra.map((item) => sourceLink(item.source_url, label(item.role))).join("")}</div></article>`;
}

function curatedPapers(detail, roles) {
  return detail.papers.filter((paper) => paper.source_kind === "curated" && roles.includes(paper.role));
}

function overview(detail) {
  const {trial, comparisons, cases} = detail;
  const stages = [
    ["Prior research", curatedPapers(detail, ["rationale", "design"]), "publications"],
    ["Trial results", curatedPapers(detail, ["primary_result"]), "publications"],
    ["Follow-up evidence", curatedPapers(detail, ["follow_up", "secondary_analysis"]), "cases-follow-up"],
  ];
  const documented = comparisons.filter((prior) => prior.links.length);
  const relatedRegistries = catalog.registries.filter((item) => item.topics.some((topic) => trial.topics.includes(topic)));
  return `
    ${assessment(trial)}
    <section class="section">${heading("Evidence lineage", "Reviewed links from background research through results and follow-up.")}
      <div class="lineage">${stages.map(([title, papers, tab]) =>
        `<div class="lineage-step"><div class="step-top"><span class="step-marker" aria-hidden="true"></span><h3>${title}</h3></div>
          <div class="step-body">${papers.length ? papers.slice(0, 2).map((paper) => `
            <div class="step-paper">${sourceLink(doiUrl(paper.doi) || paper.metadata_url, paper.title)}</div>`).join("") :
            '<p class="muted">No reviewed links yet.</p>'}</div>
          <a class="text-action" href="${trialsPath(trial.nct_id, tab)}">${papers.length ? "View evidence" : "Check available records"} <span aria-hidden="true">→</span></a>
        </div>`).join("")}</div>
    </section>
    <section class="section overview-bottom">
      <article class="summary-card">${heading("Earlier trials", "Compare studies that missed their primary endpoint.")}
        <div class="summary-stat"><strong>${documented.length}</strong> ${documented.length === 1 ? "trial with documented evidence overlap" : "trials with documented evidence overlap"}</div>
        <a class="text-action" href="${trialsPath(trial.nct_id, "comparisons")}">Compare prior trials <span aria-hidden="true">→</span></a>
      </article>
      <article class="summary-card">${heading("Disease data", "Public evidence and registry coverage for mapped conditions.")}
        <div class="summary-stat"><strong>${relatedRegistries.length}</strong> ${relatedRegistries.length === 1 ? "registry" : "registries"} <span aria-hidden="true">·</span> <strong>${cases.length}</strong> ${cases.length === 1 ? "publication" : "publications"}</div>
        <a class="text-action" href="${trialsPath(trial.nct_id, "cases-follow-up")}">Explore disease data <span aria-hidden="true">→</span></a>
      </article>
    </section>`;
}

function publications(detail) {
  const curated = detail.papers.filter((paper) => paper.source_kind === "curated");
  const indexed = new Map();
  for (const paper of detail.papers.filter((item) => item.source_kind !== "curated")) {
    if (!indexed.has(paper.id)) indexed.set(paper.id, []);
    const items = indexed.get(paper.id);
    if (!items.some((item) => item.role === paper.role && item.source_url === paper.source_url)) items.push(paper);
  }
  return `<section class="section">${heading("Reviewed publications")}
    ${curated.length ? `<div class="paper-grid">${curated.map((paper) => paperCard(paper)).join("")}</div>` :
      '<p class="empty">No publications have been reviewed for this study.</p>'}</section>
    <section class="section">${heading("Registry and index references", "Source labels are preserved for review. Trial outcomes require their own evidence.")}
      ${indexed.size ? `<details class="disclosure"><summary>Show ${indexed.size} indexed or registry-linked publications</summary>
        <div class="paper-grid">${[...indexed.values()].map(([first, ...other]) => paperCard(first, other)).join("")}</div></details>` :
        '<p class="empty">The available sources returned no indexed or registry-linked publications.</p>'}
      ${detail.references.length ? `<details class="disclosure"><summary>Show ${detail.references.length} raw registry citations</summary>
        <ul class="raw-citations">${detail.references.map((ref) => `<li><strong>${escape(words(ref.supplied_role))}</strong> ${escape(ref.citation)}</li>`).join("")}</ul></details>` : ""}
    </section>`;
}

function conditionInfo(trial) {
  return `<dl class="comparison-facts">
    <div><dt>Registered condition</dt><dd>${escape(trial.conditions.join(", ") || "Unspecified")}</dd></div>
    <div><dt>Intervention and comparators</dt><dd>${escape(trial.interventions.join(" · ") || "Unspecified")}</dd></div>
    <div><dt>Primary endpoint</dt><dd>${escape(trial.primary_endpoints.join(" · ") || "Unspecified")}</dd></div>
  </dl>`;
}

function comparisons(detail) {
  const anchor = detail.trial;
  return `<section class="section">${heading("Prior trials with a missed primary endpoint", "Compare documented citations and design details for earlier studies.")}
    ${detail.comparisons.length ? detail.comparisons.map((prior) => `
      <article class="comparison-card">
        <div class="comparison-header"><a href="${trialsPath(prior.nct_id, "comparisons")}">${escape(trialName(prior))}</a>
          ${chip(prior.links.length ? "Documented evidence overlap" : "Related condition", prior.links.length ? "sage" : "")}</div>
        ${assessment(prior)}
        ${prior.links.length ? `<ul class="overlap">${prior.links.map((link) =>
          `<li><span>${link.relationship === "shared_background" ? "Shared background paper" : "Prior results cited"}</span>
            <strong>${escape(link.title)}</strong><div class="link-row">${sourceLink(doiUrl(link.doi), "Paper")}
            ${sourceLink(link.source_url, "Selected study citation")}${sourceLink(link.prior_source_url, "Earlier study source")}</div></li>`).join("")}</ul>` :
          '<p class="context-note">The registered conditions map to a shared topic. Citation overlap is unverified.</p>'}
        <details class="comparison-details"><summary>Compare study designs</summary>
          <div class="compare-grid"><div><h3>${escape(trialName(anchor))}</h3>${conditionInfo(anchor)}</div>
          <div><h3>${escape(trialName(prior))}</h3>${conditionInfo(prior)}</div></div>
        </details>
      </article>`).join("") : '<p class="empty">No earlier studies with a reviewed primary-endpoint miss overlap the evidence or mapped conditions in this workspace.</p>'}
  </section>`;
}

function timelineView(detail) {
  const papers = new Map();
  for (const link of detail.papers) {
    if (!papers.has(link.id)) papers.set(link.id, {...link, links: []});
    papers.get(link.id).links.push(link);
  }
  const review = detail.papers.filter((link) => link.source_kind === "curated");
  const initial = review.find((link) => link.role === "design") || review[0] || detail.papers[0];
  timelineState = {
    trial: detail.trial, papers, citations: detail.citations, evidence: new Map(),
    path: initial ? [initial.id] : [], includeLeads: !review.length, pending: new Set(),
  };
  return `<section class="section" id="evidence-timeline">${heading("Evidence timeline",
    "Follow a trial’s linked publications and open a paper to trace the work it cites.")}
    <label class="timeline-option"><input type="checkbox" id="timeline-leads" ${timelineState.includeLeads ? "checked" : ""}>
      Include registry and index leads</label>
    <div class="timeline-layout"><div id="timeline-events"></div><aside id="timeline-inspector" aria-label="Selected paper"></aside></div>
  </section>`;
}

function timelineDate(value) {
  return /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value || "") ? value : "";
}

function checkedDate(value) {
  return new Date(value).toLocaleDateString("en-AU", {day: "numeric", month: "short", year: "numeric"});
}

function timelineEvents(state) {
  const selected = state.path.at(-1);
  const connected = new Set((state.evidence.get(selected)?.citations || []).map((paper) => paper.id));
  for (const edge of state.citations) {
    if (edge.citing_paper === selected) connected.add(edge.cited_paper);
  }
  const {trial} = state;
  const milestones = [
    ["first_posted", "Registry record first posted"],
    ["start_date", "Study start"],
    ["completion_date", "Study completion"],
  ].filter(([key]) => timelineDate(trial[key])).map(([key, title]) => ({
    type: "milestone", date: trial[key], title: title + (trial.milestone_types[key] === "ESTIMATED" ? " (estimated)" : ""),
  }));
  const publications = [...state.papers.values()].filter((paper) =>
    state.includeLeads || state.path.includes(paper.id) || paper.explored ||
    paper.links.some((link) => link.source_kind === "curated")).map((paper) => ({
    type: "paper", date: timelineDate(paper.published), paper,
  }));
  const notices = publications.flatMap(({paper}) => (state.evidence.get(paper.id)?.integrity.notices || [])
    .map((notice) => ({type: "notice", date: timelineDate(notice.date), paper, notice})));
  const events = [...milestones, ...publications, ...notices].sort((a, b) =>
    (a.date || "9999").localeCompare(b.date || "9999"));
  if (!events.length) return '<p class="empty">No dated milestones or linked publications are available.</p>';
  return `<ol class="timeline-list">${events.map((event) => {
    const date = event.date ? `<time datetime="${escape(event.date)}">${escape(event.date)}</time>` : "<span>Undated</span>";
    const onPath = state.path.includes(event.paper?.id);
    let body;
    if (event.type === "milestone") {
      body = `<div class="timeline-milestone"><strong>${escape(event.title)}</strong>${sourceLink(trial.source_url, "Trial record")}</div>`;
    } else if (event.type === "notice") {
      body = `<div class="timeline-milestone"><strong>${escape(event.notice.kind)} · ${escape(event.paper.title)}</strong>
        ${sourceLink(event.notice.source_url, "Retraction Watch notice source")}</div>`;
    } else {
      const paper = event.paper;
      const reviewed = paper.links.filter((link) => link.source_kind === "curated");
      const roles = reviewed.length ? reviewed : paper.links;
      const badges = [...new Set(roles.map((link) => label(link.role)))].slice(0, 3);
      if (paper.explored && !badges.length) badges.push("Cited publication");
      if (connected.has(paper.id)) badges.push("Cited by selected paper");
      body = `<button type="button" class="timeline-paper" data-timeline-paper="${paper.id}" aria-pressed="${selected === paper.id}">
        <span class="timeline-paper-title">${escape(paper.title)}</span>
        ${badges.length ? `<span class="timeline-badges">${badges.map((role) => chip(role)).join("")}</span>` : ""}
      </button>`;
    }
    return `<li class="timeline-event timeline-event-${event.type} ${onPath ? "on-path" : ""} ${connected.has(event.paper?.id) ? "cited-event" : ""}">
      <div class="event-date">${date}</div><span class="event-mark" aria-hidden="true"></span>${body}</li>`;
  }).join("")}</ol>`;
}

function timelineInspector(state) {
  const paper = state.papers.get(state.path.at(-1));
  if (!paper) return '<p class="empty">Select a linked publication to inspect its evidence.</p>';
  const evidence = state.evidence.get(paper.id);
  const path = state.path.slice(0, -1).map((id, index) => `<li><button type="button" class="text-action"
    data-trace-index="${index}">${escape(state.papers.get(id).title)}</button></li>`).join("");
  const reviewedLinks = paper.links.filter((link) => link.source_kind === "curated");
  const visibleLinks = state.includeLeads || !reviewedLinks.length ? paper.links : reviewedLinks;
  const trialLinks = visibleLinks.length ? `<ul class="evidence-link-list">${visibleLinks.map((link) =>
    `<li><strong>${escape(label(link.role))}</strong> · ${sourceLink(link.source_url, sourceLabels[link.source_kind])}
      ${link.note ? `<span>${escape(link.note)}</span>` : ""}</li>`).join("")}</ul>` : "";
  const bibliometrics = evidence?.crossref;
  const impact = evidence?.impact;
  const integrity = evidence?.integrity;
  const metrics = evidence ? `
    <dl class="timeline-metrics">
      <div><dt>Crossref citations</dt><dd>${escape(bibliometrics?.cited_by?.toLocaleString("en-AU") ?? "Unavailable")}</dd>
        ${bibliometrics?.checked_at ? `<small>Checked ${escape(checkedDate(bibliometrics.checked_at))}</small>` : ""}
        ${sourceLink(evidence.crossref_url, "Crossref metadata")}</div>
      <div><dt>Journal Impact Factor</dt><dd>${impact ? escape(impact.impact_factor + " · " + impact.impact_year) : "Unavailable"}</dd>
        ${impact ? `<small>${escape(impact.journal)}</small>${sourceLink(impact.source_url, "Publisher disclosure")}` : ""}</div>
    </dl>
    <div class="integrity-summary"><h4>Retraction Watch</h4>
      ${integrity?.checked_at ? `<p>${integrity.notices.length ? `${integrity.notices.length} matched ${integrity.notices.length === 1 ? "notice" : "notices"}`
        : "No matching notice in the checked snapshot"} · ${escape(checkedDate(integrity.checked_at))}</p>`
        : "<p>Snapshot unavailable.</p>"}
      ${integrity?.notices.length ? `<ul class="evidence-link-list">${integrity.notices.map((notice) =>
        `<li>${sourceLink(notice.source_url, notice.kind)} ${escape(notice.date || "")}
          <span>Retraction Watch record ${escape(notice.record_id)}</span></li>`).join("")}</ul>` : ""}
      ${sourceLink(integrity?.source_url, "Retraction Watch data")}</div>
    ${Object.values(evidence.errors || {}).map((message) => `<p class="timeline-status">${escape(message)}</p>`).join("")}` :
    state.pending.has(paper.id) ? '<p class="timeline-status">Checking citation and notice sources…</p>' : "";
  const citations = evidence?.citations || [];
  return `<article class="timeline-detail">
    <ol class="evidence-path" aria-label="Evidence path"><li>${escape(state.trial.nct_id)}</li>${path}</ol>
    <h3>${escape(paper.title)}</h3>
    <div class="link-row">${sourceLink(doiUrl(paper.doi) || paper.metadata_url, paper.doi ? "DOI " + paper.doi : "Publication record")}</div>
    ${trialLinks}${metrics}
    ${evidence ? `<div class="citation-backlinks"><h4>Cited work</h4>
      ${citations.length ? `<p>${citations.length} linked references${bibliometrics?.reference_count != null
        ? ` · ${escape(bibliometrics.reference_count)} references reported by Crossref` : ""}</p>
        <ul class="cited-papers">${citations.map((cited) => `<li>
          <button type="button" class="text-action" data-cited-paper="${cited.id}">${escape(cited.title)}</button>
          <div class="link-row">${cited.published ? `<span>${escape(cited.published)}</span>` : ""}
            ${cited.sources.map((source) => sourceLink(source.url, source.kind === "curated" ? "Reviewed citation" : "Crossref deposit")).join("")}</div>
        </li>`).join("")}</ul>` : "<p>No linked references available.</p>"}</div>` : ""}
  </article>`;
}

function paintTimeline(state) {
  if (timelineState !== state || route().tab !== "timeline") return;
  const events = document.querySelector("#timeline-events");
  const inspector = document.querySelector("#timeline-inspector");
  if (!events || !inspector) return;
  const focus = document.activeElement;
  const attr = ["data-timeline-paper", "data-trace-index", "data-cited-paper"].find((name) => focus.hasAttribute(name));
  events.innerHTML = timelineEvents(state);
  inspector.innerHTML = timelineInspector(state);
  if (attr) document.querySelector(`[${attr}="${CSS.escape(focus.getAttribute(attr))}"]`)?.focus({preventScroll: true});
}

async function loadTimelinePaper(state) {
  const id = state.path.at(-1);
  if (!id || state.evidence.has(id) || state.pending.has(id)) {
    paintTimeline(state);
    return;
  }
  state.pending.add(id);
  paintTimeline(state);
  try {
    const evidence = await request(`/api/papers/${id}/evidence`);
    Object.assign(state.papers.get(id), evidence.paper);
    state.evidence.set(id, evidence);
  } catch (error) {
    state.evidence.set(id, {integrity: {notices: []}, citations: [], errors: {request: error.message}});
  } finally {
    state.pending.delete(id);
    paintTimeline(state);
  }
}

function timelineClick(event) {
  if (!timelineState || route().tab !== "timeline") return;
  const button = event.target.closest("[data-timeline-paper], [data-cited-paper], [data-trace-index]");
  if (!button) return;
  const state = timelineState;
  if (button.hasAttribute("data-timeline-paper")) {
    const id = Number(button.dataset.timelinePaper);
    const depth = state.path.indexOf(id);
    state.path = depth >= 0 ? state.path.slice(0, depth + 1) : [id];
  } else if (button.hasAttribute("data-trace-index")) {
    state.path = state.path.slice(0, Number(button.dataset.traceIndex) + 1);
  } else {
    const id = Number(button.dataset.citedPaper);
    const cited = state.evidence.get(state.path.at(-1))?.citations.find((item) => item.id === id);
    if (!cited) return;
    if (!state.papers.has(id)) state.papers.set(id, {...cited, links: [], explored: true});
    const depth = state.path.indexOf(id);
    state.path = depth >= 0 ? state.path.slice(0, depth + 1) : [...state.path, id];
  }
  loadTimelinePaper(state);
  if (matchMedia("(max-width: 800px)").matches) {
    document.querySelector("#timeline-inspector")?.scrollIntoView({block: "start"});
  }
}

function registryScope(topic) {
  return catalog.icd11.find((term) => term.release === topic.release && term.key === topic.icd11_key);
}

function chapterLink(chapter) {
  return chapter ? sourceLink(chapter.source_url, `Chapter ${chapter.chapter}`) : "";
}

function trialDiscoveryLabel(topic, chapter) {
  return chapter ? `ICD-11 ${chapter.chapter} · ${topic.name}` : `${topic.name} registries`;
}

function registryTopicLinks(topics) {
  return topics.map((topic) => {
    const scope = registryScope(topic);
    const disease = scope?.code ? `ICD-11 ${scope.code} · ${topic.name}` : topic.name;
    const chapter = chapterLookup.get(topic.slug);
    return `${sourceLink(scope?.source_url || topic.mapping_url, disease)}
      <span data-chapter-link="${escape(topic.slug)}" ${chapter ? "" : "hidden"}>${chapterLink(chapter)}</span>`;
  }).join("");
}

function registryCard(registry, broaderScope = false) {
  const topics = catalog.topics.filter((topic) => registry.topics.includes(topic.slug));
  return `<article class="registry-card"><div class="paper-meta">${chip(label(registry.kind), registry.kind === "quality_registry" ? "sage" : "")}
    <span>${escape(registry.geography)}</span>${broaderScope ? chip("Broader registry scope") : ""}</div>
    ${registryTitle(registry)}<p>${escape(registry.description)}</p>
    <div class="topic-chips">${registryTopicLinks(topics)}</div>
    <div class="link-row">${sourceLink(registry.source_url, "Registry")}${sourceLink(registry.data_url, registry.data_label)}
      ${registry.catalog_url !== registry.source_url ? sourceLink(registry.catalog_url, "Directory source") : ""}</div></article>`;
}

function registryTitle(registry) {
  const name = escape(registry.name);
  const entry = catalog.registries.find((item) => item.slug === registry.slug);
  return `<h3>${entry?.kind === "quality_registry"
    ? `<a class="registry-title" href="${registryPath(entry.slug)}">${name}</a>`
    : name}</h3>`;
}

function casesAndFollowUp(detail) {
  const followUp = curatedPapers(detail, ["secondary_analysis", "follow_up"]);
  const registries = catalog.registries.filter((r) => r.topics.some((topic) => detail.trial.topics.includes(topic)));
  return `
    <section class="section">${heading("Trial follow-up and secondary analysis")}
      ${followUp.length ? `<div class="paper-grid">${followUp.map((paper) => paperCard(paper)).join("")}</div>` :
        '<p class="empty">No reviewed follow-up or secondary analysis is linked to this trial.</p>'}</section>
    <section class="section">${heading("Published cases and disease evidence", "Matched by condition. The source explains each publication’s scope.")}
      ${detail.cases.length ? `<div class="paper-grid">${detail.cases.map((paper) => paperCard(paper)).join("")}</div>` :
        '<p class="empty">No disease-level publications are catalogued for the mapped conditions.</p>'}</section>
    ${detail.registry_links.length ? `<section class="section">${heading("Registries linked to this trial")}
      <div class="paper-grid">${detail.registry_links.map((registry) => `<article class="registry-card">
        <div class="paper-meta">${chip(label(registry.relation), "sage")}</div>${registryTitle(registry)}
        <p>${escape(registry.note)}</p><div class="link-row">${sourceLink(registry.source_url, "Evidence source")}</div>
      </article>`).join("")}</div></section>` : ""}
    <section class="section">${heading("Clinical quality registries for this condition")}
      ${registries.length ? `<div class="paper-grid">${registries.map((registry) => registryCard(registry)).join("")}</div>` :
        '<p class="empty">No clinical quality registry is mapped to this study’s conditions.</p>'}</section>`;
}

function renderTrial(detail, activeTab) {
  const trial = detail.trial;
  const topics = currentTopics(trial);
  const view = {overview, timeline: timelineView, publications, comparisons, "cases-follow-up": casesAndFollowUp}[activeTab];
  main.innerHTML = `<div class="workspace">
    <div class="breadcrumb"><span>Trial explorer</span><span aria-hidden="true">/</span><span>${escape(trial.nct_id)}</span></div>
    <div class="hero"><div class="hero-meta">
      ${chip(words(trial.status), upcoming.has(trial.status) ? "sage" : "")}
      ${topics.map((topic) => `<a class="topic-tag" href="#registries" data-discovery-topic="${escape(topic.slug)}">
        ${escape(trialDiscoveryLabel(topic, chapterLookup.get(topic.slug)))}</a>`).join("")}</div>
      <h1>${escape(trialName(trial))}</h1>
      ${trial.acronym ? `<p class="trial-subtitle">${escape(trial.title)}</p>` : ""}
      <div class="hero-source">${sourceLink(trial.source_url, "ClinicalTrials.gov record")}
        ${trial.last_posted ? `<span>Registry updated <time datetime="${escape(trial.last_posted)}">${escape(trial.last_posted)}</time></span>` : ""}
      </div>
      ${trial.icd11.length ? `<dl class="trial-icd"><dt>Mapped ICD-11 conditions</dt>
        ${trial.icd11.map((term) => `<dd>${sourceLink(term.source_url, `${term.code} · ${term.title}`)}
          <span>Registered as ${escape(term.original_term)}</span></dd>`).join("")}</dl>` : ""}
      ${facts(trial)}
    </div>
    <nav class="tabs" aria-label="Trial evidence">${Object.entries(tabNames).map(([tab, text]) =>
      `<a href="${trialsPath(trial.nct_id, tab)}" ${tab === activeTab ? 'aria-current="page"' : ""}>${escape(text)}</a>`).join("")}</nav>
    ${view(detail)}</div>`;
}

function registryResults() {
  const query = directoryQuery.trim().toLowerCase();
  const code = icdQuery(query);
  const direct = new Set(code ? icdSearch(code).map((term) => term.key) : []);
  const parents = new Set(code ? catalog.icd11.filter((term) => term.code === code)
    .flatMap((term) => [...icdAncestors(term)]) : []);
  const matches = [];
  for (const registry of catalog.registries) {
    if (directoryKind && registry.kind !== directoryKind) continue;
    const topics = catalog.topics.filter((topic) => registry.topics.includes(topic.slug) &&
      (!directoryChapter || chapterLookup.get(topic.slug)?.chapter === directoryChapter));
    if (directoryChapter && !topics.length) continue;
    const exactOrNarrower = topics.some((topic) => direct.has(topic.icd11_key));
    const broader = topics.some((topic) => parents.has(topic.icd11_key));
    if (code && !exactOrNarrower && !broader) continue;
    if (!code && query && ![registry.name, ...topics.flatMap((topic) =>
      [topic.name, registryScope(topic)?.title])].some((text) => text?.toLowerCase().includes(query))) continue;
    matches.push({registry, broader: broader && !exactOrNarrower});
  }
  matches.sort((left, right) => Number(left.broader) - Number(right.broader));
  return `<p class="muted directory-count" role="status">${matches.length} ${matches.length === 1 ? "registry" : "registries"}</p>
    ${matches.length ? `<div class="paper-grid registry-grid">${matches.map(({registry, broader}) => registryCard(registry, broader)).join("")}</div>` :
      '<p class="empty">No registries match these filters.</p>'}`;
}

function chapterOptions() {
  const chapters = [...new Map([...chapterLookup.values()].map((chapter) => [chapter.chapter, chapter])).values()]
    .sort((left, right) => left.chapter.localeCompare(right.chapter));
  const placeholder = chapterLookupPending ? "Loading chapters…" : chapters.length ? "All chapters" : "Chapters unavailable";
  return `<option value="">${placeholder}</option>${chapters.map((chapter) =>
    `<option value="${escape(chapter.chapter)}" ${chapter.chapter === directoryChapter ? "selected" : ""}>${escape(chapter.chapter + " · " + chapter.title)}</option>`).join("")}`;
}

function renderDirectory() {
  main.innerHTML = `<div class="workspace directory">
    <div class="breadcrumb"><span>Registry directory</span></div>
    <div class="hero"><h1>Registry directory</h1><p class="trial-subtitle">Trial registration sources and disease-specific clinical quality registries.</p></div>
    <div class="filters">
      <label>Disease or ICD-11 code<input id="registry-query" type="search" placeholder="e.g. 2C82 or prostate cancer" value="${escape(directoryQuery)}"></label>
      <label>ICD-11 MMS chapter<select id="chapter-filter" ${chapterLookup.size ? "" : "disabled"}>${chapterOptions()}</select></label>
      <label>Registry type<select id="kind-filter"><option value="">All registry types</option>
        ${["trial_registry", "quality_registry", "aggregator"].map((kind) =>
          `<option value="${kind}" ${kind === directoryKind ? "selected" : ""}>${escape(label(kind))}</option>`).join("")}</select></label>
    </div>
    <div id="registry-results">${registryResults()}</div></div>`;
}

const documentKinds = {
  article: "Research article",
  annual_report: "Annual report",
  data_dictionary: "Data dictionary",
  funding: "Funding disclosure",
  registry_overview: "Registry documentation",
  publication_index: "Publication index",
};
const metricQualifiers = {about: "About ", more_than: "More than ", less_than: "Under ", up_to: "Up to "};
const metricNumber = new Intl.NumberFormat("en-AU", {maximumFractionDigits: 6});

function metricValue(metric) {
  const amount = metricNumber.format(metric.value);
  const qualifier = metricQualifiers[metric.qualifier] || "";
  if (metric.kind === "budget" || metric.kind === "funding") {
    return `${qualifier}${metric.unit} ${amount}`;
  }
  return `${qualifier}${amount}${metric.unit === "%" ? "%" : " " + metric.unit}`;
}

function registrySource(record) {
  return sourceLink(record.source_url, [record.source_title, record.locator].filter(Boolean).join(" · "));
}

function registryMetricGrid(metrics) {
  return `<dl class="registry-metrics">${metrics.map((metric) => `<div class="registry-card">
    <dt>${escape(metric.label)}</dt><dd class="metric-value">${escape(metricValue(metric))}</dd>
    <dd class="metric-period">${escape(metric.reporting_period)}</dd>
    <dd class="metric-detail">${escape(metric.detail)}</dd>
    <dd class="link-row">${registrySource(metric)}</dd>
  </div>`).join("")}</dl>`;
}

function registryDocument(document) {
  return `<article class="registry-card">
    <div class="paper-meta">${chip(documentKinds[document.kind])}
      ${document.publication_year ? `<span>${escape(document.publication_year)}</span>` : ""}</div>
    <h3>${escape(document.title)}</h3><p>${escape(document.summary)}</p>
    <div class="link-row">${sourceLink(document.source_url, "Open source")}
      ${document.doi ? sourceLink(doiUrl(document.doi), "DOI " + document.doi) : ""}</div>
  </article>`;
}

function renderRegistryDetail({registry, documents, metrics, datapoints}) {
  const topics = catalog.topics.filter((topic) => registry.topics.includes(topic.slug));
  const financial = metrics.filter((metric) => ["budget", "funding"].includes(metric.kind));
  const publishedMetrics = metrics.filter((metric) => !financial.includes(metric));
  const disclosures = documents.filter((document) => document.kind === "funding");
  const publications = documents.filter((document) => document.kind !== "funding");
  const domains = Map.groupBy(datapoints, (item) => item.domain);
  main.innerHTML = `<div class="workspace directory registry-profile">
    <div class="breadcrumb"><a href="#registries">Registry directory</a><span aria-hidden="true">/</span><span>${escape(registry.name)}</span></div>
    <div class="hero"><div class="hero-meta">${chip(label(registry.kind), "sage")}<span class="muted">${escape(registry.geography)}</span></div>
      <h1>${escape(registry.name)}</h1><p class="trial-subtitle">${escape(registry.description)}</p>
      <div class="topic-chips">${registryTopicLinks(topics)}</div>
      <div class="link-row">${sourceLink(registry.source_url, "Registry website")}${sourceLink(registry.data_url, registry.data_label)}</div>
    </div>
    <section class="section">${heading("Enrolment and published metrics")}
      ${publishedMetrics.length ? registryMetricGrid(publishedMetrics) : '<p class="empty">No published figures are catalogued for this registry.</p>'}
    </section>
    <section class="section">${heading("Budget and funding")}
      ${financial.some((metric) => metric.kind === "budget") ? "" : '<p class="empty">The reviewed sources did not identify a registry operating budget.</p>'}
      ${financial.length ? registryMetricGrid(financial) : ""}
      ${disclosures.length ? `<div class="paper-grid">${disclosures.map(registryDocument).join("")}</div>` : ""}
    </section>
    <section class="section">${heading("Data collected", "Selected fields documented in registry forms, data dictionaries or study protocols.")}
      ${domains.size ? `<div class="paper-grid">${[...domains].map(([domain, items]) => `<article class="registry-card registry-fields">
        <h3>${escape(domain)}</h3>
        <dl>${items.map((item) => `<div><dt>${escape(item.label)}</dt><dd>${escape(item.detail)}</dd>
          <dd>${registrySource(item)}</dd></div>`).join("")}</dl>
      </article>`).join("")}</div>` : '<p class="empty">No data collection fields are catalogued for this registry.</p>'}
    </section>
    <section class="section">${heading("Publications and documentation")}
      ${publications.length ? `<div class="paper-grid">${publications.map(registryDocument).join("")}</div>` :
        '<p class="empty">No publications are catalogued for this registry.</p>'}
    </section></div>`;
}

async function draw() {
  const generation = ++requestNumber;
  if (!catalog) return;
  const {area, trial, tab, registry} = route();
  const selected = trial || defaultTrial()?.nct_id;
  if (main.dataset.area !== area) {
    main.dataset.area = area;
    main.innerHTML = '<p class="state">Loading clinical evidence…</p>';
  }
  for (const name of ["trials", "registry"]) {
    const node = document.querySelector(`#${name}-nav`);
    if ((area === "trials") === (name === "trials")) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  }
  sidebar.hidden = area === "registries";
  document.querySelector(".shell").classList.toggle("full-width", sidebar.hidden);
  main.setAttribute("aria-busy", "true");
  try {
    if (area === "registries") {
      if (registry) {
        const detail = await request(`/api/registries/${encodeURIComponent(registry)}`);
        if (generation === requestNumber) {
          renderRegistryDetail(detail);
          main.focus({preventScroll: true});
          window.scrollTo(0, 0);
        }
      } else {
        renderDirectory();
      }
      return;
    }
    renderSidebar(selected);
    if (!selected) {
      main.innerHTML = '<p class="state">Enter an NCT identifier to import your first study.</p>';
      return;
    }
    const detail = await request(`/api/trials/${selected}`);
    if (generation !== requestNumber) return;
    renderTrial(detail, tab);
    if (tab === "timeline") loadTimelinePaper(timelineState);
  } catch (error) {
    if (generation === requestNumber) main.innerHTML = `<p class="state">${escape(error.message)}</p>`;
  } finally {
    if (generation === requestNumber) main.setAttribute("aria-busy", "false");
  }
}

document.querySelector("#search-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (importing) return;
  const nct = search.value.trim().toUpperCase();
  importStatus.hidden = false;
  if (!/^NCT\d{8}$/.test(nct)) {
    importStatus.textContent = "Enter an NCT identifier with eight digits to import.";
    return;
  }
  importing = true;
  importButton.disabled = true;
  importStatus.textContent = "Importing " + nct + "…";
  try {
    const result = await request("/api/import", {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({nct_id: nct}),
    });
    catalog = await request("/api/catalog");
    search.value = "";
    importStatus.textContent = result.messages.join(" ") || `${result.nct_id} is ready to explore.`;
    const destination = trialsPath(result.nct_id);
    if (location.hash === destination) await draw();
    else location.hash = destination;
  } catch (error) {
    importStatus.textContent = error.message;
  } finally {
    importing = false;
    importButton.disabled = false;
  }
});

search.addEventListener("input", () => {
  if (!importing) importStatus.hidden = true;
  if (catalog) renderSidebar(route().trial || defaultTrial()?.nct_id);
});

document.querySelector("#registry-nav").addEventListener("click", () => {
  directoryChapter = "";
  directoryKind = "";
  directoryQuery = "";
  if (route().area === "registries" && !route().registry) renderDirectory();
});

main.addEventListener("click", (event) => {
  const tag = event.target.closest("[data-discovery-topic]");
  if (tag) {
    const topic = catalog.topics.find((item) => item.slug === tag.dataset.discoveryTopic);
    const chapter = chapterLookup.get(topic.slug);
    directoryChapter = chapter?.chapter || "";
    directoryKind = "";
    directoryQuery = chapter ? "" : topic.name;
  }
});

main.addEventListener("click", timelineClick);

main.addEventListener("change", (event) => {
  if (event.target.id === "timeline-leads") {
    timelineState.includeLeads = event.target.checked;
    paintTimeline(timelineState);
    return;
  }
  const {id, value} = event.target;
  if (id === "chapter-filter") directoryChapter = value;
  else if (id === "kind-filter") directoryKind = value;
  else return;
  renderDirectory();
  document.getElementById(id).focus();
});

main.addEventListener("input", (event) => {
  if (event.target.id !== "registry-query") return;
  directoryQuery = event.target.value;
  document.querySelector("#registry-results").innerHTML = registryResults();
});

window.addEventListener("hashchange", draw);
request("/api/icd11/chapters").then((result) => {
  chapterLookup = new Map(Object.entries(result));
}).catch(() => {
  chapterLookup.clear();
}).finally(() => {
  chapterLookupPending = false;
  const filter = document.querySelector("#chapter-filter");
  if (filter) {
    filter.innerHTML = chapterOptions();
    filter.disabled = !chapterLookup.size;
  }
  for (const node of main.querySelectorAll("[data-chapter-link]")) {
    const chapter = chapterLookup.get(node.dataset.chapterLink);
    node.innerHTML = chapterLink(chapter);
    node.hidden = !chapter;
  }
  for (const node of main.querySelectorAll("[data-discovery-topic]")) {
    const topic = catalog.topics.find((item) => item.slug === node.dataset.discoveryTopic);
    node.textContent = trialDiscoveryLabel(topic, chapterLookup.get(topic.slug));
  }
});
request("/api/catalog").then((result) => {
  catalog = result;
  return draw();
}).catch((error) => {
  main.setAttribute("aria-busy", "false");
  main.innerHTML = `<p class="state">${escape(error.message)}</p>`;
});
