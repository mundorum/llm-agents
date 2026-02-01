# Quick Start Guide - Enhanced Pub/Sub System

## New Features

### 1. User Question Input
- Located above the agent configuration
- Enter your question here
- Available in prompts using `{question}` placeholder
- Gets published to START topic when you click Execute

### 2. Final Result Display
- Green-highlighted box at the top right
- Automatically shows results from agents publishing to "FINAL" topic
- **Important**: Make your last agent publish to "FINAL" topic to see results here

### 3. BioMistral Model Support
- Now includes `cniongolo/biomistral` for medical/scientific tasks
- Use for healthcare, clinical reasoning, biomedical analysis

## How to Use

### Step 1: Enter Your Question
In the "User Question" box, type your question:
```
What were the top 5 products by revenue in 2024?
```

### Step 2: Configure Agents
Click "Add Agent" and set up your pipeline. Example:

**Agent 1:**
- Title: `SQL Generator`
- Prompt: `Generate SQL for: {question}\nSchema: {schema}`
- Model: `phi3`
- Subscribe: `START`
- Publish: `SQL_GENERATED`

**Agent 2:**
- Title: `SQL Formatter`
- Prompt: `Format this SQL nicely: {input}`
- Model: `phi3`
- Subscribe: `SQL_GENERATED`
- Publish: `FINAL` ← **Important!**

### Step 3: Execute
Click "Execute Pipeline" and watch:
1. **Execution Log** shows each step
2. **Final Result** displays the output from the agent that published to "FINAL"

## Prompt Placeholders

You can use three placeholders in agent prompts:

| Placeholder | Contains | Example Use |
|------------|----------|-------------|
| `{question}` | User's input question | First agent in chain |
| `{input}` | Message from subscribed topic | Middle/end agents |
| `{schema}` | Database schema | Any agent needing schema |

### Example Prompt Using All Three:
```
User asked: {question}

Previous analysis: {input}

Database schema:
{schema}

Now generate the final SQL query.
```

## Medical Analysis Example

**User Question:** "Patient has fever 39°C, persistent cough, difficulty breathing"

**Agent 1: Symptom Analyzer**
- Prompt: `Extract symptoms from: {question}`
- Model: `cniongolo/biomistral`
- Subscribe: `START`
- Publish: `SYMPTOMS`

**Agent 2: Diagnosis**
- Prompt: `Based on symptoms: {input}\nProvide differential diagnosis`
- Model: `cniongolo/biomistral`
- Subscribe: `SYMPTOMS`
- Publish: `FINAL`

Result appears in the Final Result box automatically!

## Tips for Best Results

1. **Always end with FINAL**: Your last agent should publish to "FINAL" topic to display results

2. **Use {question} in first agent**: The START message contains the user's question

3. **Chain logically**: Each agent builds on the previous:
   ```
   START → Analyze → Generate → Validate → FINAL
   ```

4. **Choose right model**:
   - General tasks (SQL, text): use `phi3`
   - Medical/scientific: use `cniongolo/biomistral`

5. **Test incrementally**: Start with 2 agents, then add more

## Common Patterns

### Pattern 1: Analysis → Generation → Validation
```
Agent 1: Analyze {question} → ANALYZED
Agent 2: Generate from {input} → GENERATED  
Agent 3: Validate {input} → FINAL
```

### Pattern 2: Extract → Process → Summarize
```
Agent 1: Extract data from {question} → EXTRACTED
Agent 2: Process {input} → PROCESSED
Agent 3: Summarize {input} → FINAL
```

### Pattern 3: Medical Workflow
```
Agent 1: Categorize symptoms from {question} → CATEGORIZED
Agent 2: Diagnose based on {input} → DIAGNOSIS
Agent 3: Recommend treatment for {input} → FINAL
```

## Troubleshooting

**Q: Final Result box is empty**
- Check if your last agent publishes to "FINAL" (exact capitalization)

**Q: Nothing happens when I click Execute**
- Ensure at least one agent subscribes to "START"

**Q: Agent doesn't receive the question**
- Use `{question}` in the prompt, not `{input}` for the first agent

**Q: Chain stops early**
- Check that each agent's Publish Topic matches the next agent's Subscribe Topic
