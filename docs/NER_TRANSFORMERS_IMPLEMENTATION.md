# NER Implementation with Transformers

## Overview

NER (Named Entity Recognition) agents are now implemented using HuggingFace Transformers instead of Ollama, providing better performance and accuracy for entity extraction tasks.

## Architecture

### Dual Model System

The system now supports two types of models:

**1. LLM Models (via Ollama)**:
- phi4-mini
- MedAIBase/MedGemma1.5:4b
- deepseek-coder:1.3b

**2. NER Models (via Transformers)**:
- samrawal/bert-base-uncased_clinical-ner
- OpenMed/OpenMed-NER-AnatomyDetect-BioPatient-108M

### Model Detection

The system automatically detects model type:

```python
def is_ner_model(model_name: str) -> bool:
    ner_models = [
        "samrawal/bert-base-uncased_clinical-ner",
        "OpenMed/OpenMed-NER-AnatomyDetect-BioPatient-108M"
    ]
    return model_name in ner_models
```

### Pipeline Caching

NER pipelines are cached to avoid reloading:

```python
_ner_pipelines = {}

def get_ner_pipeline(model_name: str):
    if model_name not in _ner_pipelines:
        _ner_pipelines[model_name] = pipeline(
            "ner",
            model=model_name,
            aggregation_strategy="simple"
        )
    return _ner_pipelines[model_name]
```

**Benefits**:
- Models loaded only once
- Subsequent calls use cached pipeline
- Faster inference after first run

## How NER Processing Works

### Unified Prompt Processing

**Key Change**: NER agents now use the same prompt rendering system as LLM agents.

**Before (old approach)**:
- NER agents had special prompt handling
- Complex logic to extract "text to analyze"
- Different behavior from LLM agents

**Now (current approach)**:
- NER and LLM agents render prompts identically
- The rendered prompt IS the text to analyze for NER
- Consistent behavior across agent types

### Step-by-Step Flow

**Step 1: Prompt Rendering** (Same for all agents):
```python
# Agent prompt template
prompt_template = "Patient: {{PatientNote}}\nHistory: {{MedicalHistory}}"

# Replace placeholders
rendered = prompt_template
rendered = rendered.replace("{{PatientNote}}", "Has diabetes")
rendered = rendered.replace("{{MedicalHistory}}", "Hypertension since 2020")

# Result
rendered = "Patient: Has diabetes\nHistory: Hypertension since 2020"
```

**Step 2: Agent Type Detection**:
```python
if is_ner_model(agent.model):
    # NER path
    text_to_analyze = rendered_prompt
    entities = ner_pipeline(text_to_analyze)
else:
    # LLM path
    response = ollama.invoke(rendered_prompt)
```

**Step 3: NER Processing**:
```python
# The ENTIRE rendered prompt goes to NER
ner_pipeline = get_ner_pipeline(agent.model)
entities = ner_pipeline(rendered_prompt)

# Example output:
# [
#   {"word": "diabetes", "entity_group": "PROBLEM", ...},
#   {"word": "Hypertension", "entity_group": "PROBLEM", ...}
# ]
```

**Step 4: Output Formatting**:
- JSON for chaining: `[{"text": "diabetes", "entity_type": "PROBLEM", ...}]`
- Formatted for display: `Patient: Has [diabetes:PROBLEM]\nHistory: [Hypertension:PROBLEM] since 2020`

### Example Comparison

**LLM Agent**:
```
Prompt: "Analyze this patient: {{PatientNote}}"
Rendered: "Analyze this patient: Has diabetes mellitus"
Action: Send to Ollama → Generate analysis
Output: "The patient has type 2 diabetes..."
```

**NER Agent (with same prompt)**:
```
Prompt: "Analyze this patient: {{PatientNote}}"
Rendered: "Analyze this patient: Has diabetes mellitus"
Action: Run NER on entire rendered text
Output: 
  - "diabetes mellitus" → PROBLEM
  - (might also detect "patient" as contextual term)
```

**Key Insight**: The prompt template becomes part of what NER analyzes. This allows for:
1. Adding context: "Clinical Note: {{text}}"
2. Combining sources: "{{Symptoms}} Previous: {{History}}"
3. Preserving structure: Labels and formatting are analyzed too

### Formatting for Display

```python
def format_ner_result(text: str, entities: List[Dict]) -> str:
    # Sort entities in reverse order
    sorted_entities = sorted(entities, key=lambda x: x['start'], reverse=True)
    
    result = text
    for entity in sorted_entities:
        start = entity['start']
        end = entity['end']
        entity_type = entity['entity_group']
        original_text = text[start:end]
        
        # Replace with labeled version
        labeled = f"[{original_text}:{entity_type}]"
        result = result[:start] + labeled + result[end:]
    
    return result
```

**Why reverse order?** Prevents index shifting when inserting labels.

## Dependencies

### Added to requirements.txt

```txt
transformers==4.36.0
torch==2.1.0
```

### Why These Versions?

- **transformers 4.36.0**: Stable version with NER pipeline support
- **torch 2.1.0**: Compatible with transformers, good CUDA support

### Installation Size

- transformers: ~400MB
- torch: ~800MB (CPU) or ~2GB (CUDA)
- NER models: ~250-500MB each (downloaded on first use)

**Total**: ~2-3GB additional dependencies

## Model Download Behavior

### First Run

```bash
Loading NER model: samrawal/bert-base-uncased_clinical-ner
Downloading model files... (250MB)
[████████████████████] 100%
Model cached at: ~/.cache/huggingface/transformers/
```

**Time**: 1-3 minutes (depending on connection)

### Subsequent Runs

```bash
Loading NER model: samrawal/bert-base-uncased_clinical-ner
Using cached model from: ~/.cache/huggingface/transformers/
```

**Time**: <1 second

### Cache Location

Models cached at:
- Linux: `~/.cache/huggingface/transformers/`
- Windows: `C:\Users\<username>\.cache\huggingface\transformers\`
- Docker: `/root/.cache/huggingface/transformers/`

## Performance Characteristics

### Inference Speed

**NER Models** (transformers):
- Clinical NER: ~50-100ms per text (CPU)
- Anatomy NER: ~100-150ms per text (CPU)
- Much faster with GPU acceleration

**LLM Models** (Ollama):
- phi4-mini: ~2-5s per prompt
- MedGemma: ~3-7s per prompt
- DeepSeek: ~1-3s per prompt

**Conclusion**: NER models are 20-50x faster than LLM-based extraction

### Accuracy

**NER Models**:
- Trained specifically for entity extraction
- High precision on medical text
- Confidence scores for each entity
- Consistent, deterministic output

**LLM-based extraction**:
- More flexible (custom entity types)
- Less consistent
- May hallucinate entities
- No confidence scores

## Error Handling

### Model Loading Failures

```python
try:
    from transformers import pipeline
    TRANSFORMERS_AVAILABLE = True
except ImportError:
    TRANSFORMERS_AVAILABLE = False
```

If transformers not available:
- System logs warning
- NER agents will fail with clear error message
- LLM agents continue working normally

### NER Processing Errors

```python
def process_ner(text: str, model_name: str) -> tuple[str, List[Dict]]:
    try:
        ner_pipeline = get_ner_pipeline(model_name)
        entities = ner_pipeline(text)
        # ... process entities
        return json_output, formatted_entities
    except Exception as e:
        error_msg = f"NER processing failed: {str(e)}"
        return json.dumps({"error": error_msg}), []
```

Errors are:
- Caught gracefully
- Returned as JSON error
- Logged to execution log
- Don't crash the system

## Memory Management

### Model Memory Usage

**Per Model in Memory**:
- Clinical NER: ~400MB RAM
- Anatomy NER: ~450MB RAM

**With Both Models Loaded**: ~850MB RAM

**Plus LLM Models (Ollama)**:
- phi4-mini: ~4GB RAM
- MedGemma: ~5GB RAM
- DeepSeek: ~2GB RAM

**Total System**: 8-12GB RAM recommended

### Optimization Strategies

**1. Lazy Loading**:
```python
# Models only loaded when first used
# Not all at startup
```

**2. Pipeline Caching**:
```python
# Each model loaded once
# Reused for all subsequent calls
```

**3. Batch Processing** (future):
```python
# Process multiple texts together
# Better GPU utilization
```

## Dockerfile Changes

### Removed Ollama NER Pulls

```dockerfile
# REMOVED:
# ollama pull samrawal/bert-base-uncased_clinical-ner
# ollama pull OpenMed/OpenMed-NER-AnatomyDetect-BioPatient-108M
```

These models don't exist in Ollama registry.

### Added Note

```dockerfile
echo "NER models will be downloaded via transformers on first use"
```

### Build Time Impact

- **Before**: Attempt to pull non-existent models (fails)
- **After**: Skip NER pulls, faster build
- **Runtime**: Download on first NER agent execution

## Testing NER Agents

### Test 1: Clinical NER

**Input**:
```
Patient presents with chest pain and shortness of breath.
History of hypertension. Currently taking lisinopril 10mg daily.
```

**Expected Entities**:
```json
[
  {"text": "chest pain", "entity_type": "PROBLEM", ...},
  {"text": "shortness of breath", "entity_type": "PROBLEM", ...},
  {"text": "hypertension", "entity_type": "PROBLEM", ...},
  {"text": "lisinopril", "entity_type": "TREATMENT", ...}
]
```

### Test 2: Anatomy NER

**Input**:
```
CT scan shows mass in right lung. Heart appears normal.
Liver and spleen unremarkable.
```

**Expected Entities**:
```json
[
  {"text": "right lung", "entity_type": "ANATOMY", ...},
  {"text": "Heart", "entity_type": "ANATOMY", ...},
  {"text": "Liver", "entity_type": "ANATOMY", ...},
  {"text": "spleen", "entity_type": "ANATOMY", ...}
]
```

### Test 3: Placeholder Resolution

**Data Source**:
- Label: `PatientNote`
- Content: "Patient has diabetes mellitus type 2"

**Agent Prompt**: `{{PatientNote}}`

**Expected**: Entities extracted from data source content

## Troubleshooting

### Issue: "transformers package not available"

**Cause**: transformers not installed

**Solution**:
```bash
pip install transformers torch
```

### Issue: Model download timeout

**Cause**: Slow internet or HuggingFace down

**Solution**:
- Check internet connection
- Try again later
- Check HuggingFace status

### Issue: CUDA out of memory

**Cause**: GPU memory insufficient

**Solution**:
```python
# Force CPU usage
import os
os.environ['CUDA_VISIBLE_DEVICES'] = ''
```

### Issue: Entities not showing in NER Result box

**Cause**: "Show result" not checked

**Solution**: Check the "Show result" checkbox for NER agent

## Comparison: Transformers vs Ollama NER

| Aspect | Transformers | Ollama (if available) |
|--------|--------------|----------------------|
| Speed | Very Fast (50-100ms) | Slower (2-5s) |
| Accuracy | High (specialized) | Variable |
| Consistency | Deterministic | Varies with sampling |
| Model Size | 250-500MB | Would be 2-4GB |
| Confidence Scores | Yes | No |
| Offline Support | Yes (after download) | Yes |
| Custom Entities | No (fixed) | Yes (with prompting) |

**Conclusion**: Transformers is better for NER tasks

## Future Enhancements

Potential improvements:

1. **GPU Acceleration**: Auto-detect and use GPU if available
2. **Batch Processing**: Process multiple texts in one call
3. **Custom Models**: Allow users to add custom NER models
4. **Entity Linking**: Link entities to medical ontologies (UMLS, SNOMED)
5. **Confidence Filtering**: Only show high-confidence entities
6. **Entity Highlighting**: Color-coded entities in UI
7. **Export Entities**: Download entities as CSV/JSON
