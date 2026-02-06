from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from langchain_community.llms import Ollama
from langchain.prompts import PromptTemplate
from typing import List, Dict, Optional, AsyncGenerator
import json
import asyncio
from pathlib import Path
import os
import re

app = FastAPI(title="Pub/Sub Multi-Agent System")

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
class DataSource(BaseModel):
    label: str
    content: str

class Agent(BaseModel):
    title: str
    prompt: str
    model: str
    subscribe_topic: str
    publish_topic: Optional[str] = None
    show_result: bool = False

class ExecutionRequest(BaseModel):
    data_sources: List[DataSource]
    user_question: str = ""
    agents: List[Agent]

# Pub/Sub Bus
class MessageBus:
    def __init__(self):
        self.subscribers: Dict[str, List[Agent]] = {}
        self.messages: Dict[str, str] = {}
        
    def reset(self):
        """Reset the bus for a new execution"""
        self.subscribers = {}
        self.messages = {}
    
    def _normalize_topic(self, topic: str) -> str:
        """Normalize topic to lowercase for case-insensitive matching"""
        return topic.lower().strip()
    
    def subscribe(self, topic: str, agent: Agent):
        """Subscribe an agent to a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        if normalized not in self.subscribers:
            self.subscribers[normalized] = []
        self.subscribers[normalized].append(agent)
    
    def publish(self, topic: str, content: str):
        """Publish a message to a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        self.messages[normalized] = content
    
    def get_message(self, topic: str) -> Optional[str]:
        """Get message from a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        return self.messages.get(normalized)
    
    def get_subscribers(self, topic: str) -> List[Agent]:
        """Get all subscribers for a topic (case insensitive)"""
        normalized = self._normalize_topic(topic)
        return self.subscribers.get(normalized, [])

# Stream event helper
def create_event(event_type: str, **kwargs):
    data = {"type": event_type, **kwargs}
    return f"data: {json.dumps(data)}\n\n"

# Get LLM instance
def get_llm(model_name: str):
    return Ollama(model=model_name, temperature=0.1)

# Check if model is NER model
def is_ner_model(model_name: str) -> bool:
    """Check if the model is an NER model"""
    ner_models = [
        "samrawal/bert-base-uncased_clinical-ner",
        "OpenMed/OpenMed-NER-AnatomyDetect-BioPatient-108M"
    ]
    return model_name in ner_models

# Format NER output for display
def format_ner_result(text: str, entities: List[Dict]) -> str:
    """Format NER entities for human-readable display"""
    if not entities:
        return text
    
    # Sort entities by start position
    sorted_entities = sorted(entities, key=lambda x: x['start'])
    
    result = []
    last_end = 0
    
    for entity in sorted_entities:
        # Add text before entity
        result.append(text[last_end:entity['start']])
        # Add entity with label
        result.append(f"[{text[entity['start']:entity['end']]}:{entity['entity_type']}]")
        last_end = entity['end']
    
    # Add remaining text
    result.append(text[last_end:])
    
    return ''.join(result)

# Execute agent
async def execute_agent(agent: Agent, input_content: str, data_sources: List[DataSource], user_question: str) -> tuple[str, Optional[List[Dict]]]:
    """Execute a single agent with the given input. Returns (result, entities) where entities is for NER models."""
    llm = get_llm(agent.model)
    
    # Check if this is an NER model
    if is_ner_model(agent.model):
        # For NER models, perform entity recognition
        # The input should be the text to analyze
        prompt_text = f"Extract named entities from the following text. Return results as JSON with format: [{{'text': '...', 'entity_type': '...', 'start': int, 'end': int}}]\n\nText: {input_content}"
        
        result = llm.invoke(prompt_text)
        result_str = result if isinstance(result, str) else str(result)
        
        # Try to parse JSON result
        try:
            # Extract JSON from response (might have extra text)
            json_match = re.search(r'\[.*\]', result_str, re.DOTALL)
            if json_match:
                entities = json.loads(json_match.group())
                # Return both JSON and entities for NER formatting
                return result_str, entities
            else:
                return result_str, None
        except:
            return result_str, None
    else:
        # Regular LLM processing
        # Start with the base prompt
        prompt_text = agent.prompt
        
        # Case-insensitive replacement helper
        def replace_case_insensitive(text: str, placeholder: str, value: str) -> str:
            """Replace placeholder in text, case insensitive"""
            pattern = re.compile(re.escape(placeholder), re.IGNORECASE)
            return pattern.sub(value, text)
        
        # Replace standard placeholders (case insensitive)
        prompt_text = replace_case_insensitive(prompt_text, "{input}", input_content)
        prompt_text = replace_case_insensitive(prompt_text, "{question}", user_question)
        
        # Replace data source placeholders (case insensitive)
        for ds in data_sources:
            placeholder = "{" + ds.label + "}"
            prompt_text = replace_case_insensitive(prompt_text, placeholder, ds.content)
        
        # Invoke LLM
        result = llm.invoke(prompt_text)
        
        return (result if isinstance(result, str) else str(result)), None

# Main execution pipeline
async def execute_pipeline(request: ExecutionRequest) -> AsyncGenerator[str, None]:
    try:
        bus = MessageBus()
        
        yield create_event("bus_init")
        
        # Reset and configure subscriptions
        bus.reset()
        
        # Subscribe all agents to their topics
        for agent in request.agents:
            if agent.subscribe_topic:
                bus.subscribe(agent.subscribe_topic, agent)
                yield create_event("agent_subscribed", agent=agent.title, topic=agent.subscribe_topic)
        
        # Publish START message
        start_message = request.user_question if request.user_question else "System initialized"
        bus.publish("START", start_message)
        yield create_event("message_published", topic="START", content=start_message)
        
        # Process messages in the bus
        processed_topics = set()
        max_iterations = 20  # Prevent infinite loops
        iteration = 0
        
        while iteration < max_iterations:
            iteration += 1
            
            # Find topics that have messages but haven't been processed
            topics_to_process = [topic for topic in bus.messages.keys() if topic not in processed_topics]
            
            if not topics_to_process:
                break
            
            for topic in topics_to_process:
                subscribers = bus.get_subscribers(topic)
                
                if not subscribers:
                    yield create_event("no_subscribers", topic=topic)
                    processed_topics.add(topic)
                    continue
                
                message_content = bus.get_message(topic)
                
                for agent in subscribers:
                    yield create_event("agent_triggered", agent=agent.title, topic=topic)
                    yield create_event("agent_processing", agent=agent.title)
                    yield create_event("agent_input", content=message_content)
                    
                    # Execute agent
                    try:
                        result, entities = await execute_agent(agent, message_content, request.data_sources, request.user_question)
                        yield create_event("agent_output", content=result)
                        
                        # If agent wants to show result, send it to frontend
                        if agent.show_result:
                            yield create_event("show_result", agent=agent.title, content=result)
                            
                            # If this is an NER agent with entities, also send formatted NER result
                            if entities and is_ner_model(agent.model):
                                formatted_text = format_ner_result(message_content, entities)
                                yield create_event("ner_result", agent=agent.title, formatted_text=formatted_text)
                        
                        # Publish result to agent's publish topic (if specified)
                        if agent.publish_topic:
                            bus.publish(agent.publish_topic, result)
                            yield create_event("message_published", topic=agent.publish_topic, content=result)
                        
                        yield create_event("agent_completed", agent=agent.title)
                        
                    except Exception as e:
                        yield create_event("error", message=f"Agent {agent.title} failed: {str(e)}")
                
                processed_topics.add(topic)
        
        yield create_event("execution_complete")
        
    except Exception as e:
        yield create_event("error", message=str(e))

@app.get("/")
async def root():
    """Serve the main web interface"""
    index_file = static_dir / "index.html"
    if index_file.exists():
        return FileResponse(index_file)
    return {"message": "Place index.html in the static/ directory"}

@app.post("/execute")
async def execute(request: ExecutionRequest):
    """Execute the pub/sub agent system with streaming logs"""
    return StreamingResponse(
        execute_pipeline(request),
        media_type="text/event-stream"
    )

@app.get("/health")
async def health():
    """Health check endpoint"""
    return {"status": "ok"}

if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 7860))
    uvicorn.run(app, host="0.0.0.0", port=port)
