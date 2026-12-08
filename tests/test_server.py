"""Server checks: templating, pipeline, single-agent run, external model without key.
Needs the server running with an empty secrets folder (see tests/README.md)."""
import json, sys
from _common import ROOT, BASE
sys.path.insert(0, str(ROOT))
import httpx, server
c = httpx.Client(base_url=BASE, timeout=120)

def events(r):
    return [json.loads(l[6:]) for l in r.text.splitlines() if l.startswith('data: ')]

# templating
v = server.template_values("IN", "Q", [server.DataSource(label="My Data", content="DS")])
assert server.render_template("a {{input}} b {{ Question }} c {{my data}} d {{unknown}} e {input}", v) == "a IN b Q c DS d {{unknown}} e {input}", server.render_template("a {{input}} b {{ Question }} c {{my data}} d {{unknown}} e {input}", v)
# single pass: injected content is not re-expanded
v2 = server.template_values("{{secret}}", "", [server.DataSource(label="secret", content="LEAK")])
assert server.render_template("{{input}}", v2) == "{{secret}}"

print(c.get('/environment').json())
print(c.get('/health').json())

# full pipeline: legacy-style NER2PROLOG (kind from model name) + new-style kind
ner = json.dumps({"text": "x", "entities": [{"text": "lung", "entity_type": "ANATOMY", "start": 0, "end": 4, "score": 0.9}]})
body = {
  "data_sources": [
    {"label": "nerjson", "content": ner},
    {"label": "sink", "content": "old", "subscribe_topic": "FACTS"},
  ],
  "agents": [
    {"id": "a1", "title": "legacy", "model": "NER2PROLOG", "prompt": "{{NERJSON}}", "subscribe_topic": "START", "publish_topic": "FACTS"},
    {"id": "a2", "title": "new", "kind": "ner2prolog", "model": "", "prompt": "{{input}}", "subscribe_topic": "nothing"},
  ],
}
ev = events(c.post('/execute', json=body))
for e in ev: print(' ', {k: (v[:60] if isinstance(v, str) else v) for k, v in e.items()})
assert any(e['type'] == 'agent_completed' and e['agent_id'] == 'a1' for e in ev)
assert any(e['type'] == 'datasource_updated' and e['datasource'] == 'sink' and "entity(0, 'ANATOMY'" in e['content'] for e in ev)

# single agent: fires a2 alone with input; output updates passive ds on its publish topic only
body2 = {"agent": {"id": "a2", "title": "new", "kind": "ner2prolog", "prompt": "{{input}}", "subscribe_topic": "X", "publish_topic": "FACTS"},
         "data_sources": body["data_sources"], "input": ner}
ev = events(c.post('/execute/agent', json=body2))
print([e['type'] for e in ev])
assert [e['type'] for e in ev][-1] == 'execution_complete'
assert any(e['type'] == 'datasource_updated' for e in ev)

# external model without key -> clean agent error
body3 = {"agent": {"id": "a3", "title": "ext", "kind": "model", "model": "groq:llama", "prompt": "hi",
         "model_spec": {"name": "llama", "type": "llm", "source": "external", "provider": "groq"}}, "data_sources": []}
ev = events(c.post('/execute/agent', json=body3, ))
print([ (e['type'], e.get('message')) for e in ev if e['type'] == 'error'])
assert any(e['type'] == 'error' and e.get('agent_id') == 'a3' for e in ev)

# PDF data source: POST /extract converts a file to text
from _common import make_pdf
r = c.post('/extract', params={'name': 'Case Report.pdf'}, content=make_pdf([['Patient reports chest pain.'], ['Page two (end)']]),
           headers={'Content-Type': 'application/pdf'})
assert r.status_code == 200, r.text
doc = r.json()
print(doc)
assert doc['name'] == 'Case Report.pdf' and doc['pages'] == 2 and 'chest pain' in doc['text'] and 'Page two (end)' in doc['text']
assert doc['words'] == 7 and doc['truncated'] is False
r = c.post('/extract', params={'name': 'notes.txt'}, content='plain text notes'.encode())
assert r.status_code == 200 and r.json()['text'] == 'plain text notes' and r.json()['pages'] is None, r.text
for name, data, why in [('table.csv', b'a,b', 'Only PDF'), ('scan.pdf', make_pdf([[]]), 'No text found'),
                        ('broken.pdf', b'%PDF-1.4 nothing', 'could not be read'), ('empty.pdf', b'', 'empty')]:
    r = c.post('/extract', params={'name': name}, content=data)
    assert r.status_code == 422 and why in r.json()['detail'], (name, r.status_code, r.text)

# {{label}} of a PDF source injects its documents as one <documents> block
pdf_ds = server.DataSource(label="Paper", type="pdf", documents=[{"name": "a.pdf", "text": "Alpha"}, {"name": "b.txt", "text": "Beta"}])
server.prepare_data_sources([pdf_ds])
v3 = server.template_values("", "", [pdf_ds])
assert server.render_template("Read {{paper}}", v3) == (
    'Read <documents>\n<document name="a.pdf">\nAlpha\n</document>\n<document name="b.txt">\nBeta\n</document>\n</documents>'), v3
empty_pdf = server.DataSource(label="none", type="pdf")
server.prepare_data_sources([empty_pdf])
assert empty_pdf.content == ""

# a PDF source never subscribes, even with a subscribe topic in the request
body4 = {"data_sources": [{"label": "nerjson", "content": ner},
                          {"label": "paper", "type": "pdf", "subscribe_topic": "FACTS", "documents": [{"name": "a.pdf", "text": "Alpha"}]}],
         "agents": [{"id": "a1", "title": "n2p", "kind": "ner2prolog", "prompt": "{{nerjson}}", "subscribe_topic": "START", "publish_topic": "FACTS"}]}
ev = events(c.post('/execute', json=body4))
assert any(e['type'] == 'agent_completed' for e in ev)
assert not any(e.get('datasource') == 'paper' for e in ev), [e for e in ev if e.get('datasource') == 'paper']
print("ALL OK")
