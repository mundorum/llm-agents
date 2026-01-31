# Pub/Sub Multi-Agent System - Example Configurations

## Example 1: Natural Language to SQL Pipeline

### Agent 1: Question Analyzer
- **Title**: Question Analyzer
- **Prompt**: 
```
Given this database schema:
{schema}

User question: {input}

Analyze the question and identify:
1. What tables are needed
2. What columns are needed
3. What the user wants to retrieve

Respond with a clear analysis.
```
- **Model**: phi3
- **Subscribe Topic**: START
- **Publish Topic**: QUESTION_ANALYZED

### Agent 2: SQL Generator
- **Title**: SQL Generator
- **Prompt**:
```
Based on this analysis:
{input}

Database schema:
{schema}

Generate a SQL query that answers the user's question.
Return ONLY the SQL query, no explanation.
```
- **Model**: llama3.2:3b
- **Subscribe Topic**: QUESTION_ANALYZED
- **Publish Topic**: SQL_GENERATED

### Agent 3: SQL Validator
- **Title**: SQL Validator
- **Prompt**:
```
Check if this SQL query is valid and correct:
{input}

Schema:
{schema}

If valid, return "VALID: " followed by the query.
If invalid, return "INVALID: " followed by the corrected query.
```
- **Model**: gemma2:2b
- **Subscribe Topic**: SQL_GENERATED
- **Publish Topic**: RESULT

---

## Example 2: Medical Symptom Analysis (Using BioMistral)

### Agent 1: Symptom Extractor
- **Title**: Symptom Extractor
- **Prompt**:
```
Patient report: {input}

Extract all symptoms mentioned in the patient report.
List them clearly and concisely.
```
- **Model**: biomistral:7b-chat
- **Subscribe Topic**: START
- **Publish Topic**: SYMPTOMS_EXTRACTED

### Agent 2: Preliminary Assessment
- **Title**: Preliminary Assessment
- **Prompt**:
```
Based on these symptoms:
{input}

Provide a preliminary medical assessment including:
1. Possible conditions
2. Severity level
3. Recommended next steps

Note: This is for educational purposes only, not medical advice.
```
- **Model**: biomistral:7b-chat
- **Subscribe Topic**: SYMPTOMS_EXTRACTED
- **Publish Topic**: ASSESSMENT_COMPLETE

---

## Example 3: Research Paper Analysis

### Agent 1: Abstract Analyzer
- **Title**: Abstract Analyzer
- **Prompt**:
```
Paper abstract: {input}

Analyze the abstract and extract:
1. Main research question
2. Methodology
3. Key findings
```
- **Model**: mistral
- **Subscribe Topic**: START
- **Publish Topic**: ABSTRACT_ANALYZED

### Agent 2: Methodology Reviewer
- **Title**: Methodology Reviewer
- **Prompt**:
```
Based on this analysis:
{input}

Evaluate the research methodology:
1. Is it appropriate for the research question?
2. What are the strengths?
3. What are potential limitations?
```
- **Model**: phi3
- **Subscribe Topic**: ABSTRACT_ANALYZED
- **Publish Topic**: METHODOLOGY_REVIEWED

### Agent 3: Summary Generator
- **Title**: Summary Generator
- **Prompt**:
```
Based on this methodology review:
{input}

Generate a comprehensive summary of the paper suitable for a literature review.
```
- **Model**: llama3.2:3b
- **Subscribe Topic**: METHODOLOGY_REVIEWED
- **Publish Topic**: SUMMARY_COMPLETE

---

## Example 4: Content Moderation Pipeline

### Agent 1: Content Classifier
- **Title**: Content Classifier
- **Prompt**:
```
Content: {input}

Classify this content into one of these categories:
- SAFE
- NEEDS_REVIEW
- INAPPROPRIATE

Provide classification and brief reasoning.
```
- **Model**: gemma2:2b
- **Subscribe Topic**: START
- **Publish Topic**: CLASSIFIED

### Agent 2: Detailed Review (only for NEEDS_REVIEW)
- **Title**: Detailed Reviewer
- **Prompt**:
```
Classification result: {input}

If the content was marked as NEEDS_REVIEW, provide:
1. Specific concerns
2. Severity level (low/medium/high)
3. Recommended action

If not NEEDS_REVIEW, just respond "NO REVIEW NEEDED"
```
- **Model**: phi3
- **Subscribe Topic**: CLASSIFIED
- **Publish Topic**: REVIEW_COMPLETE

---

## Example 5: Multi-Language Translation Chain

### Agent 1: English to Spanish
- **Title**: EN to ES Translator
- **Prompt**:
```
Translate this text to Spanish:
{input}

Provide only the translation.
```
- **Model**: llama3.2:3b
- **Subscribe Topic**: START
- **Publish Topic**: ES_TRANSLATED

### Agent 2: Spanish to French
- **Title**: ES to FR Translator
- **Prompt**:
```
Translate this Spanish text to French:
{input}

Provide only the translation.
```
- **Model**: mistral
- **Subscribe Topic**: ES_TRANSLATED
- **Publish Topic**: FR_TRANSLATED

### Agent 3: Quality Check
- **Title**: Translation Quality Checker
- **Prompt**:
```
Original: (in input from START)
Final translation: {input}

Compare the meaning and check if the translation chain preserved the original meaning.
Rate quality: EXCELLENT/GOOD/FAIR/POOR
```
- **Model**: phi3
- **Subscribe Topic**: FR_TRANSLATED
- **Publish Topic**: QUALITY_CHECKED

---

## Tips for Creating Effective Agents

1. **Clear Subscribe/Publish Topics**: Use descriptive names like "SQL_GENERATED" not just "STEP2"

2. **Prompt Placeholders**: 
   - Use `{input}` for the message from the subscribed topic
   - Use `{schema}` to access the database schema
   - Both can be used together

3. **Model Selection**:
   - **gemma2:2b**: Fast, simple tasks
   - **llama3.2:3b**: Balanced speed/quality
   - **phi3**: General purpose, reliable
   - **mistral**: Complex reasoning
   - **biomistral:7b-chat**: Medical/scientific domains

4. **Chain Design**:
   - Start simple with 2-3 agents
   - Each agent should have ONE clear purpose
   - Test each agent individually first

5. **Error Handling**:
   - If an agent has no subscribers for its publish topic, the chain stops
   - Make sure START has at least one subscriber
   - Check that all topics form a connected chain

6. **Debugging**:
   - Watch the execution log carefully
   - Check which topics have subscribers
   - Verify message flow through the bus
