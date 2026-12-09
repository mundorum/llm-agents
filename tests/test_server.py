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

# {{label}} of a PDF source injects one <document> block per file, with no
# wrapper: the prompt adds its own
pdf_ds = server.DataSource(label="Paper", type="pdf", documents=[{"name": "a.pdf", "text": "Alpha"}, {"name": "b.txt", "text": "Beta"}])
server.prepare_data_sources([pdf_ds])
v3 = server.template_values("", "", [pdf_ds])
assert server.render_template("Read <documents>\n{{paper}}\n</documents>", v3) == (
    'Read <documents>\n<document name="a.pdf">\nAlpha\n</document>\n<document name="b.txt">\nBeta\n</document>\n</documents>'), v3
empty_pdf = server.DataSource(label="none", type="pdf")
server.prepare_data_sources([empty_pdf])
assert empty_pdf.content == ""

# model agents: system prompt (injected; empty sends none) and temperature,
# in process with the model calls replaced
import asyncio
sent = []
async def fake_chat(provider, model, messages, **params):
    sent.append((messages, params))
    return "ok"
class FakeLlm:
    def __init__(self, **kwargs): self.kwargs = kwargs
    def invoke(self, prompt): sent.append((prompt, self.kwargs)); return "ok"
real_chat, real_ollama = server.llm_gateway.chat, server.Ollama
server.llm_gateway.chat, server.Ollama = fake_chat, FakeLlm
try:
    ext = {"name": "llama", "type": "llm", "source": "external", "provider": "groq"}
    def run(**agent):
        agent = server.Agent(id="m", title="m", kind="model", model="x", **agent)
        return asyncio.run(server.execute_agent(agent, "IN", [pdf_ds], "Q"))
    run(model_spec=ext, prompt="Use {{input}}", system_prompt="You read <documents>{{paper}}</documents>.", temperature=0.7)
    messages, params = sent.pop()
    assert messages == [{"role": "system", "content": 'You read <documents><document name="a.pdf">\nAlpha\n</document>\n'
                                                     '<document name="b.txt">\nBeta\n</document></documents>.'},
                        {"role": "user", "content": "Use IN"}], messages
    assert params == {"temperature": 0.7}, params
    run(model_spec=ext, prompt="Hi", system_prompt="  ")             # empty: no system message, default temperature
    assert sent.pop() == ([{"role": "user", "content": "Hi"}], {"temperature": server.DEFAULT_TEMPERATURE})
    run(prompt="Hi {{question}}", system_prompt="Be brief.", temperature=0)   # no spec: internal Ollama
    prompt, kwargs = sent.pop()
    assert prompt == "Hi Q" and kwargs["system"] == "Be brief." and kwargs["temperature"] == 0, kwargs
    run(prompt="Hi")
    prompt, kwargs = sent.pop()
    assert kwargs["system"] is None and kwargs["temperature"] == server.DEFAULT_TEMPERATURE, kwargs
finally:
    server.llm_gateway.chat, server.Ollama = real_chat, real_ollama
r = c.post('/execute/agent', json={"agent": {"id": "t", "title": "t", "kind": "model", "prompt": "x", "temperature": 3},
                                   "data_sources": []})
assert r.status_code == 422, r.text

# a PDF source never subscribes, even with a subscribe topic in the request
body4 = {"data_sources": [{"label": "nerjson", "content": ner},
                          {"label": "paper", "type": "pdf", "subscribe_topic": "FACTS", "documents": [{"name": "a.pdf", "text": "Alpha"}]}],
         "agents": [{"id": "a1", "title": "n2p", "kind": "ner2prolog", "prompt": "{{nerjson}}", "subscribe_topic": "START", "publish_topic": "FACTS"}]}
ev = events(c.post('/execute', json=body4))
assert any(e['type'] == 'agent_completed' for e in ev)
assert not any(e.get('datasource') == 'paper' for e in ev), [e for e in ev if e.get('datasource') == 'paper']

# standalone (the test server sets no platform variables): no sign-in, no service key
assert c.get('/platform').json() == {"auth": False, "app": "agents", "authScript": "/static/common/auth.js", "configsApi": None}
assert c.get('/environment').status_code == 200

# Mundorum platform: with AGENTS_API_KEY, the API needs the proxy's bearer key;
# the page, static files, /platform and /health stay public
import os, asyncio
async def in_process(calls):
    """Status codes of (method, path, headers) calls made to the app in this process."""
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url='http://app') as ac:
        return [(await ac.request(method, path, headers=headers)).status_code for method, path, headers in calls]
os.environ['AGENTS_API_KEY'] = 'test-service-key'
try:
    api = [('GET', '/environment'), ('GET', '/status'), ('POST', '/execute'), ('POST', '/execute/agent'), ('POST', '/extract')]
    codes = asyncio.run(in_process([(m, p, {}) for m, p in api] + [(m, p, {'Authorization': 'Bearer wrong'}) for m, p in api]))
    assert codes == [401] * 10, codes
    public = ['/', '/platform', '/health', '/static/js/app.js']
    codes = asyncio.run(in_process([('GET', '/environment', {'Authorization': 'Bearer test-service-key'})] + [('GET', p, {}) for p in public]))
    assert codes == [200] * 5, codes
finally:
    del os.environ['AGENTS_API_KEY']
assert server.get_llm('phi4-mini').base_url == server.OLLAMA_BASE_URL
# OLLAMA_BASE_URL with a trailing slash (e.g. an https URL copied from a browser) loses it
import subprocess
out = subprocess.run([sys.executable, '-c', 'import server; print(server.OLLAMA_BASE_URL)'], cwd=str(ROOT), capture_output=True, text=True,
                     env={**os.environ, 'OLLAMA_BASE_URL': 'https://ollama.example.org/'}).stdout.strip().splitlines()[-1]
assert out == 'https://ollama.example.org', out
print("ALL OK")
