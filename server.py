from fastapi import FastAPI, Request, Depends, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field
from langchain_community.llms import Ollama
from typing import List, Dict, Optional, AsyncGenerator
import json
import asyncio
from pathlib import Path
import os
import re
import csv
import io
import threading
import hmac

import llm_gateway
import documents

# System version (not the version of a user's configuration).
SYSTEM_VERSION = "2.0"

# ── Deployment settings ─────────────────────────────────────────────────────
# Every one is optional: unset, the app runs standalone as on HuggingFace.
# Inside the Mundorum platform (docs/ARCHITECTURE.md, "Mundorum platform"):
#   MUNDORUM_PLATFORM=1  the page requires the platform's shared sign-in
#   AGENTS_API_KEY       the API answers only requests carrying
#                        "Authorization: Bearer <key>" (the platform's proxy)
#   OLLAMA_BASE_URL      Ollama server for internal LLMs (e.g. the host's)
PLATFORM_MODE = os.environ.get("MUNDORUM_PLATFORM", "").strip().lower() in ("1", "true", "yes")
# No trailing slash: the client appends "/api/generate".
OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "").strip().rstrip("/") or "http://localhost:11434"

def require_service_key(authorization: str = Header(default="")):
    """With AGENTS_API_KEY set, API calls must come from the platform's proxy."""
    key = os.environ.get("AGENTS_API_KEY", "")
    if key and not hmac.compare_digest(authorization.encode(), f"Bearer {key}".encode()):
        raise HTTPException(status_code=401, detail="Missing or invalid service key.")

api_auth = [Depends(require_service_key)]

# Import transformers for NER
try:
    from transformers import pipeline
    TRANSFORMERS_AVAILABLE = True
except ImportError:
    TRANSFORMERS_AVAILABLE = False
    print("Warning: transformers not available, NER models will not work")

# Import PySwip for Prolog agent
try:
    from pyswip import Prolog
    PYSWIP_AVAILABLE = True
except Exception as e:
    PYSWIP_AVAILABLE = False
    print(f"Warning: PySwip not available or SWI-Prolog not installed. Prolog agent will not work. Error: {e}")


app = FastAPI(title="Pub/Sub Multi-Agent System", version=SYSTEM_VERSION)

db_ready = False
con = None
db_lock = threading.Lock()

# Enable CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Mount static files
static_dir = Path(__file__).parent / "static"
static_dir.mkdir(exist_ok=True)
app.mount("/static", StaticFiles(directory=static_dir), name="static")

# Models
class DocumentText(BaseModel):
    """One file of a PDF data source: its name and extracted text."""
    name: str = ""
    text: str = ""

class DataSource(BaseModel):
    label: str
    content: str = ""
    type: str = "passive"      # passive | active | pdf
    subscribe_topic: Optional[str] = None
    append_content: bool = False
    split_last_line: bool = False
    first_topic: Optional[str] = None
    next_topic: Optional[str] = None
    publish_topic: Optional[str] = None
    documents: List[DocumentText] = []   # pdf only

class ModelSpec(BaseModel):
    """A model from the browser's environment model list."""
    name: str
    type: str = "llm"          # llm | ner
    source: str = "internal"   # internal (Ollama / transformers) | external (llm_gateway)
    provider: Optional[str] = None  # external only: a key of llm_gateway.PROVIDERS

class Agent(BaseModel):
    # "model_spec" would clash with pydantic's protected "model_" namespace.
    model_config = ConfigDict(protected_namespaces=())

    id: Optional[str] = None
    title: str
    # model | sql | prolog | ner2prolog. Missing in 1.x requests, where the
    # kind was encoded in `model` ("SQL", "PROLOG", "NER2PROLOG").
    kind: Optional[str] = None
    prompt: Optional[str] = ""
    # LLM model agents only: a system prompt (same {{name}} injection; empty
    # sends none) and the call's temperature (None: DEFAULT_TEMPERATURE).
    system_prompt: Optional[str] = ""
    temperature: Optional[float] = Field(default=None, ge=0, le=2)
    model: str = ""
    model_spec: Optional[ModelSpec] = None
    subscribe_topic: str = ""
    publish_topic: Optional[str] = None
    facts_rules: Optional[str] = ""
    query: Optional[str] = ""

class ExecutionRequest(BaseModel):
    data_sources: List[DataSource]
    user_question: str = ""
    agents: List[Agent]

class SingleAgentRequest(BaseModel):
    """Run one agent alone: it fires once with `input`, its output reaches
    views and passive data sources, but no other agent."""
    agent: Agent
    data_sources: List[DataSource] = []
    input: str = ""
    user_question: str = ""

class Query(BaseModel):
    sql: str
    
# Pub/Sub Bus
class MessageBus:
    def __init__(self):
        self.subscribers: Dict[str, List[Agent]] = {}
        self.datasource_subscribers: Dict[str, List[DataSource]] = {}
        self.messages: Dict[str, str] = {}
        self.message_queue: List[Dict[str, str]] = []
        
    def reset(self):
        """Reset the bus for a new execution"""
        self.subscribers = {}
        self.datasource_subscribers = {}
        self.messages = {}
        self.message_queue = []
    
    def _normalize_topic(self, topic: str) -> str:
        """Normalize topic to lowercase for case-insensitive matching"""
        return topic.lower().strip()
    
    def subscribe(self, topic: str, agent: Agent):
        """Subscribe an agent to a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        if normalized not in self.subscribers:
            self.subscribers[normalized] = []
        self.subscribers[normalized].append(agent)
    
    def subscribe_datasource(self, topic: str, datasource: DataSource):
        """Subscribe a data source to a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        if normalized not in self.datasource_subscribers:
            self.datasource_subscribers[normalized] = []
        self.datasource_subscribers[normalized].append(datasource)
    
    def publish(self, topic: str, content: str):
        """Publish a message to a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        self.messages[normalized] = content
        self.message_queue.append({"topic": normalized, "content": content})
    
    def get_message(self, topic: str) -> Optional[str]:
        """Get message from a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        return self.messages.get(normalized)
    
    def get_subscribers(self, topic: str) -> List[Agent]:
        """Get all subscribers for a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        return self.subscribers.get(normalized, [])
    
    def get_datasource_subscribers(self, topic: str) -> List[DataSource]:
        """Get all data source subscribers for a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        return self.datasource_subscribers.get(normalized, [])

def is_active_datasource(datasource: DataSource) -> bool:
    return datasource.type.lower().strip() == "active"

def is_pdf_datasource(datasource: DataSource) -> bool:
    return datasource.type.lower().strip() == "pdf"

def is_passive_datasource(datasource: DataSource) -> bool:
    return not is_active_datasource(datasource) and not is_pdf_datasource(datasource)

def prepare_data_sources(data_sources: List[DataSource]) -> None:
    """A PDF data source's content is one <document name="…"> block per
    file, with no wrapper (the prompt adds its own, e.g.
    <documents>{{label}}</documents>): that is what {{label}} injects. PDF
    sources never subscribe to topics."""
    for datasource in data_sources:
        if is_pdf_datasource(datasource):
            datasource.content, _ = documents.document_blocks([d.model_dump() for d in datasource.documents])

def parse_csv_rows(content: str) -> List[Dict[str, str]]:
    """Parse CSV content into row dictionaries using the first line as headers."""
    if not content.strip():
        return []

    reader = csv.DictReader(io.StringIO(content), skipinitialspace=True)
    rows = []
    for row in reader:
        if row is None:
            continue
        rows.append({
            (key or "").strip(): (value or "").strip()
            for key, value in row.items()
            if key is not None and key.strip()
        })
    return rows

def format_csv_row(row: Dict[str, str]) -> str:
    return "\n".join(f"* {field}: {value}" for field, value in row.items())

# Stream event helper
def create_event(event_type: str, **kwargs):
    data = {"type": event_type, **kwargs}
    return f"data: {json.dumps(data)}\n\n"

# Temperature of a model agent that doesn't set one (the value used before
# agents had their own).
DEFAULT_TEMPERATURE = 0.1

# Get LLM instance. No system prompt leaves the model's own default in place
# (an empty string would replace it).
def get_llm(model_name: str, temperature: float = DEFAULT_TEMPERATURE, system: Optional[str] = None):
    return Ollama(model=model_name, temperature=temperature, base_url=OLLAMA_BASE_URL, system=system or None)

# NER pipeline cache
_ner_pipelines = {}

def get_ner_pipeline(model_name: str):
    """Get or create NER pipeline for the specified model"""
    if not TRANSFORMERS_AVAILABLE:
        raise RuntimeError("transformers package not available")
    
    if model_name not in _ner_pipelines:
        print(f"Loading NER model: {model_name}")
        _ner_pipelines[model_name] = pipeline(
            "ner",
            model=model_name,
            aggregation_strategy="simple"
        )
    return _ner_pipelines[model_name]

# Legacy fallback: requests without a model_spec name the NER models directly.
LEGACY_NER_MODELS = {
    "samrawal/bert-base-uncased_clinical-ner",
    "OpenMed/OpenMed-NER-AnatomyDetect-BioPatient-108M",
}

AGENT_KINDS = {"model", "sql", "prolog", "ner2prolog"}
LEGACY_KIND_MODELS = {"SQL": "sql", "PROLOG": "prolog", "NER2PROLOG": "ner2prolog"}

def agent_kind(agent: Agent) -> str:
    """model | sql | prolog | ner2prolog"""
    if agent.kind:
        kind = agent.kind.lower().strip()
        if kind in AGENT_KINDS:
            return kind
    return LEGACY_KIND_MODELS.get((agent.model or "").upper().strip(), "model")

def resolve_model_spec(agent: Agent) -> ModelSpec:
    if agent.model_spec:
        return agent.model_spec
    name = agent.model or ""
    return ModelSpec(name=name, type="ner" if name in LEGACY_NER_MODELS else "llm")

def is_sql_agent(agent: Agent) -> bool:
    return agent_kind(agent) == "sql"

def is_prolog_agent(agent: Agent) -> bool:
    return agent_kind(agent) == "prolog"

def is_ner_to_prolog_agent(agent: Agent) -> bool:
    return agent_kind(agent) == "ner2prolog"

# Prompt injection: {{name}} (case insensitive, inner spaces allowed) is
# replaced by the value of `input`, `question` or a data source label.
# Unknown names are left untouched. Replacement is a single pass, so injected
# content is never itself expanded.
PLACEHOLDER_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")

def template_values(input_content: str, user_question: str, data_sources: List[DataSource]) -> Dict[str, str]:
    values = {ds.label.strip().lower(): ds.content for ds in data_sources if ds.label and ds.label.strip()}
    values["input"] = input_content
    values["question"] = user_question
    return values

def render_template(text: Optional[str], values: Dict[str, str]) -> str:
    def substitute(match: re.Match) -> str:
        key = match.group(1).strip().lower()
        return values[key] if key in values else match.group(0)
    return PLACEHOLDER_RE.sub(substitute, text or "")


# Format NER output for display
def format_ner_result(text: str, entities: List[Dict]) -> str:
    """Format NER entities for human-readable display"""
    if not entities:
        return text
    
    # Sort entities by start position in reverse to avoid index issues
    sorted_entities = sorted(entities, key=lambda x: x['start'], reverse=True)
    
    result = text
    for entity in sorted_entities:
        start = entity['start']
        end = entity['end']
        entity_type = entity['entity_group']
        original_text = text[start:end]
        
        # Replace entity with labeled version
        labeled = f"[{original_text}:{entity_type}]"
        result = result[:start] + labeled + result[end:]
    
    return result

# Execute SQL query
def ensure_database_ready():
    """Initialize the vector database lazily when an SQL agent is executed."""
    global con, db_ready

    if db_ready:
        return

    with db_lock:
        if db_ready:
            return

        print("Initializing database on demand...")
        from database import init_db
        from db_extensions import register_extensions

        con = init_db()
        register_extensions(con)
        db_ready = True
        print("Database ready.")

def execute_sql_query(sql: str) -> tuple[str, Optional[Dict]]:
    """Execute SQL query and return JSON result + formatted dict"""
    try:
        ensure_database_ready()
        result = con.execute(sql).fetchall()
        columns = [desc[0] for desc in con.description]

        formatted_result = {
            "columns": columns,
            "rows": result,
            "row_count": len(result)
        }
        json_output = json.dumps(formatted_result, indent=2)
        return json_output, formatted_result
    except Exception as e:
        error_msg = f"SQL execution failed: {str(e)}"
        return json.dumps({"error": error_msg}), None


def clean_prolog_value(val):
    if isinstance(val, bytes):
        return val.decode('utf-8')
    elif isinstance(val, list):
        return [clean_prolog_value(item) for item in val]
    elif isinstance(val, dict):
        return {k: clean_prolog_value(v) for k, v in val.items()}
    elif type(val).__name__ in ('Atom', 'Functor', 'Variable'):
        return str(val)
    else:
        return val

def execute_prolog_query(facts_rules: str, query: str) -> tuple[str, Optional[Dict]]:
    """Execute Prolog rules/facts and queries using PySwip"""
    if not PYSWIP_AVAILABLE:
        error_msg = "Prolog execution failed: PySwip is not available or SWI-Prolog is not installed on the system."
        return json.dumps({"error": error_msg}), None

    try:
        import tempfile
        
        # Extract query text and strip ?- prefix if present
        query_text = query.strip()
        if query_text.startswith("?-"):
            query_text = query_text[2:].strip()
        if query_text.endswith("."):
            query_text = query_text[:-1].strip()

        if not query_text:
            return json.dumps({"error": "Prolog execution failed: No query specified."}), None

        # Write facts and rules to a temp file and consult it
        with tempfile.NamedTemporaryFile(mode='w', suffix='.pl', delete=False) as f:
            f.write(facts_rules)
            temp_path = f.name

        try:
            prolog = Prolog()
            safe_path = temp_path.replace('\\', '/')
            # Consult the temporary file
            list(prolog.query(f"consult('{safe_path}')"))
            
            # Execute query
            solutions = list(prolog.query(query_text))
            
            # Clean up the output to be JSON-serializable
            cleaned_solutions = [clean_prolog_value(sol) for sol in solutions]
            
            formatted_result = {
                "solutions": cleaned_solutions,
                "solution_count": len(solutions)
            }
            return json.dumps(formatted_result, indent=2), formatted_result
        finally:
            try:
                os.remove(temp_path)
            except OSError:
                pass
    except Exception as e:
        error_msg = f"Prolog execution failed: {str(e)}"
        return json.dumps({"error": error_msg}), None

# Process NER with transformers pipeline

def process_ner(text: str, model_name: str) -> tuple[str, List[Dict]]:
    """Process text with NER pipeline and return JSON + formatted entities"""
    try:
        ner_pipeline = get_ner_pipeline(model_name)
        
        # Run NER
        entities = ner_pipeline(text)
        
        # Convert to our format with proper type conversion
        formatted_entities = []
        for entity in entities:
            formatted_entities.append({
                "text": str(entity['word']),
                "entity_type": str(entity['entity_group']),
                "start": int(entity['start']),
                "end": int(entity['end']),
                "score": float(entity.get('score', 0.0))  # Convert numpy float32 to Python float
            })
        
        # Create JSON output with proper serialization
        json_output = json.dumps(formatted_entities, indent=2)
        
        return json_output, formatted_entities
        
    except Exception as e:
        error_msg = f"NER processing failed: {str(e)}"
        return json.dumps({"error": error_msg}), []

# Convert NER JSON to Prolog facts
def convert_ner_to_prolog(ner_json: str) -> tuple[str, int]:
    """Convert NER JSON output to Prolog entity facts. Returns (prolog_text, fact_count)."""
    try:
        data = json.loads(ner_json)
        entities = data.get("entities", [])

        facts = []
        for i, entity in enumerate(entities):
            text = entity.get("text", "").replace("'", "\\'")
            entity_type = entity.get("entity_type", "").replace("'", "\\'")
            start = entity.get("start", 0)
            end = entity.get("end", 0)
            score = round(entity.get("score", 0.0), 4)
            facts.append(f"entity({i}, '{entity_type}', '{text}', {start}, {end}, {score}).")

        return "\n".join(facts), len(facts)
    except Exception as e:
        return f"% Error: {str(e)}", 0

# Execute agent
async def execute_agent(agent: Agent, input_content: str, data_sources: List[DataSource], user_question: str) -> tuple[str, Optional[List[Dict]], Optional[str]]:
    """Execute a single agent with the given input. Returns (result, entities, analyzed_text) where entities is for NER models."""

    values = template_values(input_content, user_question, data_sources)
    prompt_text = render_template(agent.prompt, values)

    # Check agent type
    if is_sql_agent(agent):
        # SQL agent: rendered prompt IS the SQL query
        sql_query = prompt_text.strip()
        
        # If prompt is empty, use input content as SQL
        if not sql_query:
            sql_query = input_content
        
        # Execute SQL query
        json_result, query_result = execute_sql_query(sql_query)
        
        # Return JSON result, query result dict, and the SQL that was executed
        return json_result, None, sql_query
        
    elif is_prolog_agent(agent):
        facts_rules_text = agent.facts_rules if agent.facts_rules else ""
        query_text = agent.query if agent.query else ""

        # Fallback for backward compatibility if new fields are not populated
        if not facts_rules_text.strip() and not query_text.strip():
            fallback_code = prompt_text.strip()
            if not fallback_code:
                fallback_code = input_content
            lines = fallback_code.splitlines()
            facts_rules_lines = []
            parsed_query = ""
            for line in lines:
                stripped = line.strip()
                if not stripped:
                    continue
                if stripped.startswith("?-"):
                    parsed_query = stripped[2:].strip()
                    if parsed_query.endswith("."):
                        parsed_query = parsed_query[:-1].strip()
                else:
                    facts_rules_lines.append(line)
            facts_rules_text = "\n".join(facts_rules_lines)
            query_text = parsed_query
        else:
            # Track whether {{input}} is explicitly embedded so we don't also append
            has_input_placeholder = bool(re.search(r'\{\{\s*input\s*\}\}', facts_rules_text, re.IGNORECASE))

            facts_rules_text = render_template(facts_rules_text, values)
            query_text = render_template(query_text, values)

            # Append subscribed content below existing facts/rules for inference
            if input_content.strip() and not has_input_placeholder:
                facts_rules_text = facts_rules_text.rstrip() + "\n" + input_content.strip()
            
        # Execute Prolog query
        json_result, query_result = execute_prolog_query(facts_rules_text, query_text)
        
        combined_code = f"% Facts & Rules:\n{facts_rules_text}\n\n% Query:\n?- {query_text}."
        return json_result, None, combined_code
        
    elif is_ner_to_prolog_agent(agent):
        # Input is NER JSON; if the rendered prompt is empty, fall back to raw input
        ner_json = prompt_text.strip() if prompt_text.strip() else input_content
        prolog_facts, _ = convert_ner_to_prolog(ner_json)
        return prolog_facts, None, prolog_facts

    # Model agent: the rendered prompt goes to an internal or external model
    spec = resolve_model_spec(agent)
    if not spec.name:
        raise ValueError("no model selected")

    # LLMs: the rendered system prompt, sent only when not empty, and the
    # agent's temperature.
    system_text = render_template(agent.system_prompt, values).strip()
    temperature = DEFAULT_TEMPERATURE if agent.temperature is None else agent.temperature

    if spec.source == "external":
        if spec.type != "llm":
            raise ValueError(f"external {spec.type.upper()} models are not supported")
        messages = [{"role": "system", "content": system_text}] if system_text else []
        messages.append({"role": "user", "content": prompt_text})
        result = await llm_gateway.chat(
            spec.provider or "",
            spec.name,
            messages,
            temperature=temperature,
        )
        return result, None, None

    if spec.type == "ner":
        # For NER models, the rendered prompt IS the text to analyze
        text_to_analyze = prompt_text

        # If prompt is empty, use input content directly
        if not text_to_analyze.strip():
            text_to_analyze = input_content

        # Process with NER pipeline
        json_result, entities = process_ner(text_to_analyze, spec.name)

        # Package both the text and entities into a single JSON response
        packaged_result = {
            "text": text_to_analyze,
            "entities": entities
        }
        packaged_json = json.dumps(packaged_result, indent=2)

        return packaged_json, entities, text_to_analyze

    # Internal LLM (Ollama); run off the event loop so events keep streaming
    llm = get_llm(spec.name, temperature, system_text)
    result = await asyncio.to_thread(llm.invoke, prompt_text)

    return (result if isinstance(result, str) else str(result)), None, None

def update_passive_datasource(datasource: DataSource, topic: str, message_content: str) -> str:
    """Apply a bus message to a passive data source; returns the event to stream."""
    datasource_message = message_content
    if datasource.split_last_line:
        datasource_message = message_content.splitlines()[-1] if message_content.splitlines() else ""

    if datasource.append_content and datasource.content:
        separator = "" if datasource.content.endswith("\n") else "\n"
        datasource.content = f"{datasource.content}{separator}{datasource_message}"
    else:
        datasource.content = datasource_message
    return create_event("datasource_updated",
                        datasource=datasource.label,
                        topic=topic,
                        content=datasource.content,
                        appended=datasource.append_content,
                        split_last_line=datasource.split_last_line)

async def run_agent(agent: Agent, topic: str, message_content: str, data_sources: List[DataSource],
                    user_question: str, bus: "MessageBus") -> AsyncGenerator[str, None]:
    """Trigger one agent with a message and publish its result on the bus.

    Shared by the full pipeline and the single-agent run. Every agent event
    carries agent_id so the browser can show the agent's status."""
    aid = agent.id
    yield create_event("agent_triggered", agent=agent.title, agent_id=aid, topic=topic)
    yield create_event("agent_processing", agent=agent.title, agent_id=aid)
    yield create_event("agent_input", agent_id=aid, content=message_content)

    try:
        initializing_database = is_sql_agent(agent) and not db_ready
        if initializing_database:
            yield create_event("database_initializing")

        result, entities, analyzed_text = await execute_agent(agent, message_content, data_sources, user_question)

        if initializing_database and db_ready:
            yield create_event("database_ready")

        yield create_event("agent_output", agent_id=aid, content=result)

        # Special handling for SQL agents
        if is_sql_agent(agent) and analyzed_text:
            # analyzed_text contains the SQL query that was executed
            result_dict = json.loads(result) if not result.startswith("{\"error\"") else {"error": "Query failed"}
            if "row_count" in result_dict:
                yield create_event("sql_result",
                                   sql=analyzed_text,
                                   rows=result_dict["row_count"])

        # Special handling for Prolog agents
        if is_prolog_agent(agent) and analyzed_text:
            # analyzed_text contains the Prolog code that was executed
            result_dict = json.loads(result) if not result.startswith("{\"error\"") else {"error": "Query failed"}
            if "solution_count" in result_dict:
                yield create_event("prolog_result",
                                   code=analyzed_text,
                                   solutions=result_dict["solution_count"])

        # Special handling for NER-to-Prolog agents
        if is_ner_to_prolog_agent(agent) and result:
            fact_count = len([l for l in result.strip().splitlines() if l.strip()])
            yield create_event("ner_to_prolog_result",
                               facts=result,
                               fact_count=fact_count)

        # Publish result to agent's publish topic (if specified)
        if agent.publish_topic:
            bus.publish(agent.publish_topic, result)
            yield create_event("message_published", topic=agent.publish_topic, content=result)

        yield create_event("agent_completed", agent=agent.title, agent_id=aid)

    except Exception as e:
        yield create_event("error", agent_id=aid, message=f"Agent {agent.title} failed: {str(e)}")

# Main execution pipeline
async def execute_pipeline(request: ExecutionRequest) -> AsyncGenerator[str, None]:
    try:
        bus = MessageBus()
        datasource_states = {}
        has_active_datasource = any(is_active_datasource(ds) for ds in request.data_sources)
        prepare_data_sources(request.data_sources)

        yield create_event("bus_init")

        # Reset and configure subscriptions
        bus.reset()

        # Subscribe all agents to their topics
        for agent in request.agents:
            if agent.subscribe_topic:
                bus.subscribe(agent.subscribe_topic, agent)
                yield create_event("agent_subscribed", agent=agent.title, agent_id=agent.id, topic=agent.subscribe_topic)

        # Subscribe data sources to their topics
        for datasource in request.data_sources:
            if is_active_datasource(datasource):
                datasource_states[id(datasource)] = {
                    "rows": parse_csv_rows(datasource.content),
                    "cursor": -1
                }
                if datasource.first_topic:
                    bus.subscribe_datasource(datasource.first_topic, datasource)
                    yield create_event("datasource_subscribed", datasource=datasource.label, topic=datasource.first_topic)
                if datasource.next_topic:
                    bus.subscribe_datasource(datasource.next_topic, datasource)
                    yield create_event("datasource_subscribed", datasource=datasource.label, topic=datasource.next_topic)
            elif is_passive_datasource(datasource) and datasource.subscribe_topic:
                bus.subscribe_datasource(datasource.subscribe_topic, datasource)
                yield create_event("datasource_subscribed", datasource=datasource.label, topic=datasource.subscribe_topic)

        # Publish START message
        start_message = request.user_question if request.user_question else "System initialized"
        bus.publish("START", start_message)
        yield create_event("message_published", topic="START", content=start_message)

        # Process messages in the bus. A queue allows active data sources to react
        # to repeated FIRST/NEXT messages on the same topic.
        max_events = 200  # Prevent infinite loops
        processed_events = 0
        queue_index = 0
        processed_topics = set()

        while processed_events < max_events:
            if queue_index >= len(bus.message_queue):
                break

            event = bus.message_queue[queue_index]
            queue_index += 1
            processed_events += 1

            topic = event["topic"]
            message_content = event["content"]

            subscribers = bus.get_subscribers(topic)
            datasource_subscribers = bus.get_datasource_subscribers(topic)
            topic_already_processed = not has_active_datasource and topic in processed_topics

            if topic_already_processed:
                datasource_subscribers = [
                    datasource for datasource in datasource_subscribers
                    if not is_active_datasource(datasource) and datasource.append_content
                ]
                subscribers = []
                if not datasource_subscribers:
                    continue

            if not subscribers and not datasource_subscribers:
                yield create_event("no_subscribers", topic=topic)
                if not has_active_datasource:
                    processed_topics.add(topic)
                continue

            # Update or dispatch data sources that subscribe to this topic
            for datasource in datasource_subscribers:
                if is_active_datasource(datasource):
                    if not datasource.publish_topic:
                        yield create_event("error", message=f"Active data source {datasource.label} has no publish topic")
                        continue

                    state = datasource_states.get(id(datasource))
                    if state is None:
                        state = {"rows": parse_csv_rows(datasource.content), "cursor": -1}
                        datasource_states[id(datasource)] = state

                    normalized_topic = bus._normalize_topic(topic)
                    first_topic = bus._normalize_topic(datasource.first_topic) if datasource.first_topic else None
                    next_topic = bus._normalize_topic(datasource.next_topic) if datasource.next_topic else None

                    if first_topic and normalized_topic == first_topic:
                        state["cursor"] = 0
                    elif next_topic and normalized_topic == next_topic:
                        if state["cursor"] < 0:
                            yield create_event("datasource_exhausted",
                                               datasource=datasource.label,
                                               topic=topic)
                            continue
                        state["cursor"] += 1
                    else:
                        continue

                    if state["cursor"] < 0 or state["cursor"] >= len(state["rows"]):
                        yield create_event("datasource_exhausted",
                                           datasource=datasource.label,
                                           topic=topic)
                        continue

                    row_content = format_csv_row(state["rows"][state["cursor"]])
                    datasource.content = row_content
                    yield create_event("datasource_dispatched",
                                       datasource=datasource.label,
                                       source_topic=topic,
                                       publish_topic=datasource.publish_topic,
                                       row=state["cursor"] + 1,
                                       content=row_content)
                    bus.publish(datasource.publish_topic, row_content)
                    yield create_event("message_published", topic=datasource.publish_topic, content=row_content)
                else:
                    yield update_passive_datasource(datasource, topic, message_content)

            # Process agents that subscribe to this topic
            for agent in subscribers:
                async for agent_event in run_agent(agent, topic, message_content, request.data_sources,
                                                   request.user_question, bus):
                    yield agent_event

            if not has_active_datasource:
                processed_topics.add(topic)

        if processed_events >= max_events and queue_index < len(bus.message_queue):
            yield create_event("error", message=f"Execution stopped after {max_events} bus events to prevent an infinite loop")

        yield create_event("execution_complete")

    except Exception as e:
        yield create_event("error", message=str(e))

async def execute_single_agent(request: SingleAgentRequest) -> AsyncGenerator[str, None]:
    """Run one agent alone with the given input.

    Its result is published (so views subscribed to the publish topic show it)
    and passive data sources subscribed to that topic are updated, but no
    other agent and no active data source reacts."""
    try:
        bus = MessageBus()
        agent = request.agent
        prepare_data_sources(request.data_sources)
        yield create_event("bus_init", single_agent=agent.title, agent_id=agent.id)

        topic = agent.subscribe_topic or "(direct)"
        async for agent_event in run_agent(agent, topic, request.input, request.data_sources,
                                           request.user_question, bus):
            yield agent_event

        for published in bus.message_queue:
            for datasource in request.data_sources:
                if (is_passive_datasource(datasource) and datasource.subscribe_topic
                        and bus._normalize_topic(datasource.subscribe_topic) == published["topic"]):
                    yield update_passive_datasource(datasource, published["topic"], published["content"])

        yield create_event("execution_complete", single_agent=agent.title, agent_id=agent.id)

    except Exception as e:
        yield create_event("error", message=str(e))

# Environment: the original model set (the browser keeps its own editable
# copy) and which external providers have an API key on this server.
DEFAULT_MODELS_FILE = Path(os.environ.get("DEFAULT_MODELS_FILE", Path(__file__).parent / "default_models.json"))

def load_default_models() -> List[Dict]:
    try:
        with open(DEFAULT_MODELS_FILE, encoding="utf-8") as f:
            return json.load(f).get("models", [])
    except (OSError, ValueError) as e:
        print(f"Warning: could not read {DEFAULT_MODELS_FILE}: {e}")
        return []

@app.on_event("startup")
def startup_event():
    print(f"Pub/Sub Multi-Agent System {SYSTEM_VERSION} ready. Database will initialize on first SQL agent execution.")
    print(f"Ollama: {OLLAMA_BASE_URL}; Mundorum platform sign-in: {'on' if PLATFORM_MODE else 'off'}; "
          f"service key: {'required' if os.environ.get('AGENTS_API_KEY') else 'off'}")

@app.get("/")
async def root():
    """Serve the main web interface"""
    index_file = static_dir / "index.html"
    if index_file.exists():
        return FileResponse(index_file)
    return {"message": "Place index.html in the static/ directory"}

@app.get("/platform")
def platform():
    """Public: whether this deployment runs inside the Mundorum platform, where
    the page signs in with the platform's shared auth module before any API call."""
    return {"auth": PLATFORM_MODE, "app": "agents", "authScript": "/static/common/auth.js",
            # Save/Load go to the platform database through this (relative)
            # path, served by the platform itself, not by this app.
            "configsApi": "api/configs/" if PLATFORM_MODE else None}

@app.get("/environment", dependencies=api_auth)
def environment():
    """System version, default model list and external provider status (never keys)."""
    return {
        "systemVersion": SYSTEM_VERSION,
        "defaultModels": load_default_models(),
        "providers": llm_gateway.configured_providers(),
    }

@app.post("/execute", dependencies=api_auth)
async def execute(request: ExecutionRequest):
    """Execute the pub/sub agent system with streaming logs"""
    return StreamingResponse(
        execute_pipeline(request),
        media_type="text/event-stream"
    )

@app.post("/execute/agent", dependencies=api_auth)
async def execute_agent_alone(request: SingleAgentRequest):
    """Execute a single agent alone with streaming logs"""
    return StreamingResponse(
        execute_single_agent(request),
        media_type="text/event-stream"
    )

@app.post("/extract", dependencies=api_auth)
async def extract_document(request: Request, name: str = "document.pdf"):
    """Text of one PDF or TXT file for a PDF data source. The body is the
    file's raw bytes; `name` is its file name. Nothing is stored.
    → {name, text, pages, words, truncated}, or 422/413 {detail}."""
    length = request.headers.get("content-length", "")
    if length.isdigit() and int(length) > documents.MAX_FILE_BYTES:
        return JSONResponse(status_code=413, content={
            "detail": f"The file is larger than {documents.MAX_FILE_BYTES // (1024 * 1024)} MB."})
    data = await request.body()
    try:
        # pypdf is CPU-bound: keep the event loop (and running streams) free.
        return await asyncio.to_thread(documents.extract, name, data)
    except documents.SourceError as e:
        status = 413 if len(data) > documents.MAX_FILE_BYTES else 422
        return JSONResponse(status_code=status, content={"detail": str(e)})

@app.get("/health")
async def health():
    """Health check endpoint"""
    return {"status": "ok", "version": SYSTEM_VERSION}

@app.get("/status", dependencies=api_auth)
def status():
    return {"ready": db_ready}

if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 7860))
    uvicorn.run(app, host="0.0.0.0", port=port)
